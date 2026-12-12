const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { parse } = require('parse5');

const origin = 'https://stephens.page';
const blogIndex = 'blog/index.html';
const fixedPages = ['index.html', 'about.html', 'contact.html', blogIndex];
const tags = [
    { attribute: 'property', role: 'og:image' },
    { attribute: 'name', role: 'twitter:image' },
    { attribute: 'name', role: 'twitter:card' },
];
const largeCard = 'summary_large_image';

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

function listedPages(document, tracked) {
    const pages = new Set();
    for (const list of descendants(document)) {
        if (!attr(list, 'class')?.split(/\s+/).includes('notes-list')) continue;
        for (const link of descendants(list)) {
            if (link.tagName !== 'a' || !attr(link, 'href')) continue;
            const href = attr(link, 'href');
            const route = localPath(href, documentUrl(blogIndex));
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

function ownedFingerprint({ directory, stem }, file) {
    if (file === null || path.posix.dirname(file) !== directory) return undefined;
    const name = path.posix.basename(file);
    if (name === `${stem}.jpg`) return null; // Legacy page-owned JPEG.
    if (!name.startsWith(`${stem}-`)) return undefined;
    return /^([a-f0-9]{12})\.jpg$/.exec(name.slice(stem.length + 1))?.[1];
}

function parsePage(file, html) {
    const document = parse(html, { sourceCodeLocationInfo: true });
    const elements = document.childNodes.find((node) => node.tagName === 'html').childNodes;
    const head = elements.find((node) => node.tagName === 'head');
    const metadata = tags.map(({ attribute, role }) => head.childNodes.filter((node) =>
        node.tagName === 'meta' && attr(node, attribute)?.trim().toLowerCase() === role));
    return { file, html, document, head, metadata, location: previewLocation(file) };
}

function imageReferences(page) {
    return page.metadata.slice(0, 2).flat().map((node) =>
        localPath(attr(node, 'content') ?? '', documentUrl(page.file)));
}

async function readInventory(root) {
    const tracked = new Set(execFileSync('git', ['ls-files', '-z', '--', '*.html', '*.jpg'],
        { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean));
    const index = parsePage(blogIndex, await fs.readFile(path.join(root, blogIndex), 'utf8'));
    const listed = listedPages(index.document, tracked);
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
    return createHash('sha256').update(bytes).digest('hex').slice(0, 12);
}

function checkedUrl(page) {
    assert.equal(new Set(page.metadata.flat()).size, page.metadata.flat().length,
        `${page.file}: expected a separate meta tag for each Social preview role`);
    const [openGraph, twitter, card] = page.metadata.map((nodes, index) => {
        assert.equal(nodes.length, 1, `${page.file}: expected one ${tags[index].role} tag, found ${nodes.length}`);
        return attr(nodes[0], 'content');
    });
    assert.equal(card, largeCard, `${page.file}: expected twitter:card=${largeCard}`);
    assert.equal(openGraph, twitter, `${page.file}: Open Graph and Twitter image URLs must agree`);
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
            assert.ok(image.fractions.every((fraction) => fraction < 0.005),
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
    const values = [url, url, largeCard];
    const replaced = new Map();
    const missing = [];
    for (const [index, { attribute, role }] of tags.entries()) {
        const nodes = page.metadata[index];
        const tag = `<meta ${attribute}="${role}" content="${values[index]}">`;
        if (!nodes.length) missing.push(tag);
        for (const [position, node] of nodes.entries()) {
            if (!replaced.has(node)) replaced.set(node, []);
            if (position === 0) replaced.get(node).push({ tag, value: values[index] });
        }
    }
    const edits = [];
    for (const [node, replacements] of replaced) {
        const roles = page.metadata.filter((nodes) => nodes.includes(node));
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

async function retireImages(root, tracked, retired) {
    if (!retired.size) return;
    for (const file of tracked) {
        if (!file.endsWith('.html')) continue;
        const document = parse(await fs.readFile(path.join(root, file), 'utf8'));
        for (const node of descendants(document)) {
            for (const { name, value } of node.attrs ?? []) {
                const urls = name === 'srcset' || name === 'imagesrcset'
                    ? value.split(',').map((candidate) => candidate.trim().split(/\s+/)[0]) : [value];
                for (const url of urls) retired.delete(localPath(url, documentUrl(file)));
            }
        }
    }
    for (const file of retired) await fs.rm(path.join(root, file), { force: true });
}

async function capturePreviews(root, { pages, tracked }, imageAdapter) {
    const updates = [];
    const retired = new Set();
    for (const page of pages) {
        const bytes = await imageAdapter.render(urlPath(page.file));
        const { directory, stem } = page.location;
        const file = `${directory}/${stem}-${fingerprint(bytes)}.jpg`;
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
    const inventory = await readInventory(root);
    if (operation === 'capture') return capturePreviews(root, inventory, imageAdapter);
    assert.equal(operation, 'check', 'expected check or capture');
    return checkPreviews(inventory.pages, imageAdapter);
}

module.exports = { runSocialPreviews };
