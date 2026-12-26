const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { parse } = require('parse5');

const origin = 'https://stephens.page';
const blogIndex = 'blog/index.html';
const fixedPages = ['index.html', 'about.html', 'contact.html', blogIndex];
// Colors inside these posts' photos match the retired oatmeal.
const paletteExempt = new Set([
    'blog/brandywine-oak-private-wealths-dynamic-content/index.html',
    'blog/corsage-removal-with-photoshop/index.html',
]);
const imageRoles = ['og:image', 'twitter:image'];
const metadataAttributes = { 'og:image': 'property', 'twitter:image': 'name', 'twitter:card': 'name' };
const largeCard = 'summary_large_image';
const fingerprintLength = 12;
const fingerprintPattern = new RegExp(`^[a-f0-9]{${fingerprintLength}}$`);
// Include metadata and fallback image references inside noscript.
const htmlParseOptions = { scriptingEnabled: false };

function urlPath(file) {
    return '/' + file.split('/').map(encodeURIComponent).join('/');
}

function localPath(value, base) {
    try {
        const url = new URL(value, base);
        if (url.origin !== origin) return null;
        const segments = url.pathname.split('/').slice(1).map(decodeURIComponent);
        if (segments.some((segment) => /[/\\\0]/.test(segment))) return null;
        return segments.join('/');
    } catch {
        return null;
    }
}

function attr(node, name) {
    return node.attrs?.find((attribute) => attribute.name === name)?.value;
}

function* descendants(node) {
    for (const child of node.childNodes ?? []) {
        yield child;
        yield* descendants(child);
    }
}

function documentUrl(file) {
    const pathname = urlPath(file);
    return origin + (file === 'index.html' || file.endsWith('/index.html') ? pathname.slice(0, -10) : pathname);
}

function documentBase(document, file) {
    const fallback = documentUrl(file);
    for (const node of descendants(document)) {
        if (node.tagName !== 'base' || attr(node, 'href') === undefined) continue;
        try {
            const base = new URL(attr(node, 'href'), fallback);
            return ['data:', 'javascript:'].includes(base.protocol) ? fallback : base.href;
        } catch {
            return fallback;
        }
    }
    return fallback;
}

function listedPages(index, tracked) {
    const pages = new Set();
    const base = documentBase(index.document, index.file);
    for (const list of descendants(index.document)) {
        if (!attr(list, 'class')?.split(/\s+/).includes('notes-list')) continue;
        for (const link of descendants(list)) {
            if (link.tagName !== 'a' || !attr(link, 'href')) continue;
            const href = attr(link, 'href');
            const route = localPath(href, base);
            if (route === null) continue;
            const directory = route === '' || route.endsWith('/') ? route : route + '/';
            const file = [route, directory + 'index.html', route + '.html']
                .find((candidate) => candidate.endsWith('.html') && tracked.has(candidate));
            assert.ok(file, `${blogIndex}: listed page /${route} has no tracked HTML`);
            pages.add(file);
        }
    }
    return pages;
}

function previewLocation(file) {
    const basename = path.posix.basename(file, '.html');
    const stem = basename === 'index' ? 'og' : `og-${basename}`;
    const directory = path.posix.join(path.posix.dirname(file), 'media');
    return { directory, stem };
}

function previewFile({ directory, stem }, hash) {
    return `${directory}/${stem}${hash ? '-' + hash : ''}.jpg`;
}

function ownedFingerprint(location, file) {
    if (file === null || path.posix.dirname(file) !== location.directory) return undefined;
    if (file === previewFile(location)) return null; // Legacy page-owned JPEG.
    const hash = path.posix.basename(file, '.jpg').slice(-fingerprintLength);
    if (fingerprintPattern.test(hash) && file === previewFile(location, hash)) return hash;
}

function parsePage(file, html) {
    const document = parse(html, { ...htmlParseOptions, sourceCodeLocationInfo: true });
    const elements = document.childNodes.find((node) => node.tagName === 'html').childNodes;
    const head = elements.find((node) => node.tagName === 'head');
    const metaTags = [...descendants(document)].filter((node) => node.tagName === 'meta');
    const metadata = Object.fromEntries(Object.entries(metadataAttributes).map(([role, attribute]) => [
        role, metaTags.filter((node) => attr(node, attribute)?.trim().toLowerCase() === role),
    ]));
    return { file, html, document, head, metadata, location: previewLocation(file) };
}

function imageReferences(page) {
    const base = documentBase(page.document, page.file);
    return imageRoles.flatMap((role) => page.metadata[role]).map((node) =>
        localPath(attr(node, 'content') ?? '', base));
}

async function readInventory(root) {
    const tracked = new Set(execFileSync('git', ['ls-files', '-z', '--', '*.html', '*.jpg'],
        { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean));
    const index = parsePage(blogIndex, await fs.readFile(path.join(root, blogIndex), 'utf8'));
    const listed = listedPages(index, tracked);
    const required = new Set([...fixedPages, ...listed]);
    const blogFiles = [...tracked].filter((file) => file.startsWith('blog/'));
    const trackedImages = [...tracked].filter((file) => file.endsWith('.jpg'));
    const candidates = new Set([...required, ...blogFiles.filter((file) => file.endsWith('.html'))]);
    const pages = [];
    for (const file of [...candidates].sort()) {
        const page = file === blogIndex ? index : parsePage(file, await fs.readFile(path.join(root, file), 'utf8'));
        const owns = (image) => ownedFingerprint(page.location, image) !== undefined;
        page.priorImages = [...imageReferences(page), ...trackedImages].filter(owns);
        if (required.has(file) || page.priorImages.length) pages.push(page);
    }
    return { pages, tracked };
}

function fingerprint(bytes) {
    return createHash('sha256').update(bytes).digest('hex').slice(0, fingerprintLength);
}

function checkedUrl(page) {
    const matched = Object.values(page.metadata).flat();
    assert.equal(new Set(matched).size, matched.length,
        `${page.file}: expected a separate meta tag for each Social preview role`);
    for (const [role, nodes] of Object.entries(page.metadata)) {
        assert.equal(nodes.length, 1, `${page.file}: expected one ${role} tag, found ${nodes.length}`);
        assert.ok(nodes[0].parentNode === page.head, `${page.file}: expected ${role} tag directly in <head>`);
    }
    assert.equal(attr(page.metadata['twitter:card'][0], 'content'), largeCard,
        `${page.file}: expected twitter:card=${largeCard}`);
    const openGraph = attr(page.metadata['og:image'][0], 'content');
    assert.equal(openGraph, attr(page.metadata['twitter:image'][0], 'content'),
        `${page.file}: Open Graph and Twitter image URLs must agree`);
    const file = localPath(openGraph ?? '', documentUrl(page.file));
    const hash = ownedFingerprint(page.location, file);
    assert.ok(hash && openGraph === origin + urlPath(file),
        `${page.file}: expected a canonical page-owned fingerprinted JPEG URL, got ${openGraph}`);
    return { pathname: urlPath(file), hash };
}

async function checkPreviews(pages, imageAdapter) {
    const checked = [];
    for (const page of pages) {
        const { pathname, hash } = checkedUrl(page);
        try {
            const image = await imageAdapter.inspect(pathname);
            assert.equal(image.status, 200, `HTTP ${image.status} for ${pathname}`);
            assert.match(image.contentType ?? '', /^image\/jpeg(?:\s*;|$)/i, `expected JPEG at ${pathname}`);
            assert.equal(fingerprint(image.bytes), hash, 'filename must fingerprint the JPEG bytes');
            assert.equal(image.width, 1200, 'expected a 1200px-wide JPEG');
            assert.equal(image.height, 630, 'expected a 630px-high JPEG');
            assert.ok(paletteExempt.has(page.file) || image.fractions.every((fraction) => fraction < 0.005),
                `retired copper/oatmeal visible (${image.fractions})`);
        } catch (error) {
            throw new Error(`${page.file}: ${error.message}`, { cause: error });
        }
        checked.push(page.file);
    }
    return checked;
}

function insertTags(page, missing) {
    const head = page.head.sourceCodeLocation;
    const end = head?.endTag?.startOffset;
    const newline = page.html.includes('\r\n') ? '\r\n' : '\n';
    if (end !== undefined) {
        const startOfLine = page.html.lastIndexOf('\n', end - 1) + 1;
        const indent = page.html.slice(startOfLine, end);
        if (/^[\t ]*$/.test(indent)) {
            return { start: startOfLine, end: startOfLine,
                text: missing.map((tag) => `${indent}    ${tag}${newline}`).join('') };
        }
        return { start: end, end, text: missing.join('') };
    }
    const elements = page.head.parentNode;
    const offset = head?.startTag?.endOffset
        ?? page.head.childNodes.find((node) => node.sourceCodeLocation)?.sourceCodeLocation.startOffset
        ?? elements.childNodes.find((node) => node.tagName === 'body').sourceCodeLocation?.startOffset
        ?? elements.sourceCodeLocation?.startTag?.endOffset
        ?? page.document.childNodes.find((node) => node.nodeName === '#documentType')?.sourceCodeLocation.endOffset
        ?? 0;
    return { start: offset, end: offset, text: missing.join('') };
}

function updateMetadata(page, url) {
    const replaced = new Map();
    const missing = [];
    for (const [role, nodes] of Object.entries(page.metadata)) {
        const value = role === 'twitter:card' ? largeCard : url;
        const tag = `<meta ${metadataAttributes[role]}="${role}" content="${value}">`;
        const headTag = nodes.find((node) => node.parentNode === page.head);
        if (!headTag) missing.push(tag);
        for (const node of nodes) {
            if (!replaced.has(node)) replaced.set(node, []);
            if (node === headTag) replaced.get(node).push({ tag, value });
        }
    }
    const edits = [];
    for (const [node, replacements] of replaced) {
        const roles = Object.values(page.metadata).filter((nodes) => nodes.includes(node));
        const location = node.sourceCodeLocation;
        if (roles.length === 1 && replacements.length === 1) {
            const { value } = replacements[0];
            if (attr(node, 'content') === value) continue;
            const content = location.attrs.content;
            const text = `content="${value}"`;
            if (content) edits.push({ start: content.startOffset, end: content.endOffset, text });
            else {
                const end = Math.max(...Object.values(location.attrs).map((attribute) => attribute.endOffset));
                edits.push({ start: end, end, text: ' ' + text });
            }
        } else {
            edits.push({ start: location.startOffset, end: location.endOffset,
                text: replacements.map(({ tag }) => tag).join('') });
        }
    }
    if (missing.length) edits.push(insertTags(page, missing));
    let html = page.html;
    for (const { start, end, text } of edits.sort((a, b) => b.start - a.start || b.end - a.end)) {
        html = html.slice(0, start) + text + html.slice(end);
    }
    return html;
}

async function stageFile(destination, bytes, publish) {
    const stage = await fs.mkdtemp(path.join(path.dirname(destination), '.preview-'));
    const staged = path.join(stage, 'staged');
    try {
        await fs.writeFile(staged, bytes);
        await publish(staged);
    } finally {
        await fs.rm(stage, { recursive: true, force: true });
    }
}

async function publishImage(destination, bytes) {
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await stageFile(destination, bytes, async (staged) => {
        try {
            await fs.link(staged, destination);
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
            const existing = (await fs.lstat(destination)).isFile() && await fs.readFile(destination);
            assert.ok(existing && bytes.equals(existing), `existing JPEG has different bytes at ${destination}`);
        }
    });
}

function cssUrls(css) {
    return Array.from(css.matchAll(/\burl\(\s*(?:"([^"]*)"|'([^']*)'|([^'"()]*?))\s*\)/gi),
        ([, doubleQuoted, singleQuoted, unquoted]) => doubleQuoted ?? singleQuoted ?? unquoted);
}

function* referencedUrls(document) {
    for (const node of descendants(document)) {
        if (node.tagName === 'style') {
            for (const child of node.childNodes) yield* cssUrls(child.value ?? '');
        }
        for (const { name, value } of node.attrs ?? []) {
            if (name === 'srcset' || name === 'imagesrcset') {
                yield* value.split(',').map((candidate) => candidate.trim().split(/\s+/)[0]);
            } else if (name === 'style') {
                yield* cssUrls(value);
            } else {
                yield value;
            }
        }
    }
}

async function retireImages(root, tracked, retired) {
    if (!retired.size) return;
    for (const file of tracked) {
        if (!file.endsWith('.html')) continue;
        const document = parse(await fs.readFile(path.join(root, file), 'utf8'), htmlParseOptions);
        const base = documentBase(document, file);
        for (const url of referencedUrls(document)) retired.delete(localPath(url, base));
    }
    for (const file of retired) await fs.rm(path.join(root, file), { force: true });
}

async function capturePreviews(root, { pages, tracked }, imageAdapter) {
    const updates = [];
    const retired = new Set();
    for (const page of pages) {
        const bytes = await imageAdapter.render(urlPath(page.file));
        const file = previewFile(page.location, fingerprint(bytes));
        const pathname = urlPath(file);
        const html = updateMetadata(page, origin + pathname);
        updates.push({ page, file, pathname, bytes, html });
        for (const old of page.priorImages) if (old !== file) retired.add(old);
    }

    // Every render succeeds before publication starts. Link each JPEG before replacing its HTML.
    for (const { page, file, bytes, html } of updates) {
        try {
            await publishImage(path.join(root, file), bytes);
            if (html === page.html) continue;
            const destination = path.join(root, page.file);
            const { mode } = await fs.stat(destination);
            await stageFile(destination, html, async (staged) => {
                await fs.chmod(staged, mode & 0o777);
                await fs.rename(staged, destination);
            });
        } catch (error) {
            throw new Error(`${page.file}: ${error.message}`, { cause: error });
        }
    }
    await retireImages(root, tracked, retired);
    return updates.map(({ page, pathname }) => ({ file: page.file, pathname }));
}

async function runSocialPreviews({ root, operation, imageAdapter }) {
    if (operation === 'check') {
        const { pages } = await readInventory(root);
        return checkPreviews(pages, imageAdapter);
    }
    assert.equal(operation, 'capture', 'expected check or capture');
    const gitDirectory = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: root, encoding: 'utf8' }).trimEnd();
    const lock = path.join(gitDirectory, 'social-preview-capture.lock');
    try {
        await fs.mkdir(lock);
    } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        throw new Error(`Social preview capture lock already exists at ${lock}`, { cause: error });
    }
    // Hold the lock from inventory through retirement so another capture cannot republish a retired URL.
    try {
        return await capturePreviews(root, await readInventory(root), imageAdapter);
    } finally {
        await fs.rmdir(lock);
    }
}

module.exports = { runSocialPreviews };
