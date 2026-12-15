const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { runSocialPreviews } = require('../private/social_previews');

const origin = 'https://stephens.page';
const original = Buffer.from('abc');
const originalName = 'og-ba7816bf8f01.jpg';
const changed = Buffer.from('hello');
const changedName = 'og-2cf24dba5fb0.jpg';

function imageTags(url) {
    return `<meta content='${url}' property='og:image'>
    <meta name=twitter:card content=summary_large_image>
    <meta content="${url}" name="twitter:image">`;
}

function html(head, body = '') {
    return `<!doctype html><html lang="en">
<head>
    <title>Example</title>
    ${head}
</head>
<body>${body}</body></html>\n`;
}

async function fixture(t, cards = '', indexHead = '') {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'social-previews-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const git = (...args) => execFileSync('git', args, { cwd: root });
    git('init', '-q');
    const read = (file, encoding) => fs.readFile(path.join(root, file), encoding);
    const write = async (file, data) => {
        const filename = path.join(root, file);
        await fs.mkdir(path.dirname(filename), { recursive: true });
        await fs.writeFile(filename, data);
    };
    const imageAdapter = {
        render: async () => original,
        inspect: async (pathname) => ({
            status: 200, contentType: 'image/jpeg', bytes: await read(decodeURIComponent(pathname).slice(1)),
            width: 1200, height: 630, fractions: [0, 0],
        }),
    };
    const image = async (directory, name = originalName) => {
        const file = `${directory}/${name}`;
        await write(file, original);
        return `${origin}/${file}`;
    };
    await write('index.html', html(imageTags(await image('media'))));
    await write('about.html', html(imageTags(await image('media', 'og-about-ba7816bf8f01.jpg'))));
    await write('contact.html', html(imageTags(await image('media', 'og-contact-ba7816bf8f01.jpg'))));
    const blogIndex = html(imageTags(await image('blog/media')) + indexHead, `<ul class="notes-list">${cards}</ul>`);
    await write('blog/index.html', blogIndex);
    return {
        root, git, read, write, image, imageAdapter,
        run: (operation) => runSocialPreviews({ root, operation, imageAdapter }),
    };
}

test('a listed nested page gets its first Social preview without changing unrelated HTML', async (t) => {
    const site = await fixture(t, '<li><a href="paper/?from=index#intro">Paper</a></li>', '<base href="/blog/series/">');
    const file = 'blog/series/paper/index.html';
    const originalHtml = html('<meta name="description" content="A &amp; B">', '<p id="intro">Intro</p>');
    await site.write(file, originalHtml);
    site.git('add', '.');
    site.git('reset', '--', file);
    await assert.rejects(site.run('check'), /blog\/series\/paper\/.*no tracked HTML/i);
    site.git('add', '-N', '--', file);

    await assert.rejects(site.run('check'), /blog\/series\/paper\/index\.html:.*og:image/);
    await site.run('capture');
    const updated = await site.read(file, 'utf8');
    const expectedUrl = `${origin}/blog/series/paper/media/${originalName}`;
    assert.ok(updated.includes(`<meta property="og:image" content="${expectedUrl}">`));
    assert.ok(updated.includes(`<meta name="twitter:image" content="${expectedUrl}">`));
    assert.ok(updated.includes('<meta name="twitter:card" content="summary_large_image">'));
    assert.equal(updated.replace(/^    <meta (?:property="og:image"|name="twitter:[^"]+").*\n/gm, ''), originalHtml);
    assert.deepEqual(await site.read(`blog/series/paper/media/${originalName}`), original);
    await site.run('check');
});

test('unlisted blog pages opt in with their own reference or tracked JPEG', async (t) => {
    const site = await fixture(t);
    const draft = 'blog/draft/index.html';
    const essay = 'blog/series/index.html';
    const custom = html(imageTags(await site.image('card/media')));
    await site.write(draft, html(imageTags(`${origin}/blog/draft/media/og.jpg`)));
    await site.write(essay, html(''));
    await site.image('blog/series/media');
    await site.write('blog/unlisted/index.html', html(''));
    await site.write('card/index.html', custom);
    await site.write('resume/index.html', custom);
    await site.write('product/index.html', custom);
    site.git('add', '.');

    await assert.rejects(site.run('check'), /blog\/draft\/index\.html:.*fingerprinted JPEG/);
    assert.deepEqual((await site.run('capture')).map(({ file }) => file),
        ['about.html', draft, 'blog/index.html', essay, 'contact.html', 'index.html']);
    assert.deepEqual(await site.run('check'),
        ['about.html', draft, 'blog/index.html', essay, 'contact.html', 'index.html']);
    for (const directory of ['card', 'resume', 'product']) assert.equal(await site.read(`${directory}/index.html`, 'utf8'), custom);
});

test('check rejects duplicate Open Graph tags and capture repairs the pair and card', async (t) => {
    const site = await fixture(t, '<li><a href="/blog/draft/">Draft</a></li>');
    const file = 'blog/draft/index.html';
    const url = await site.image('blog/draft/media');
    await site.write(file, html(`<meta content="${url}" property="og:image">
    <meta property='og:image' content='${url}'>
    <meta name=twitter:card content=summary>
    <meta name="twitter:image:alt" content="Draft cover">`));
    site.git('add', '.');

    await assert.rejects(site.run('check'), /blog\/draft\/index\.html: expected one og:image tag, found 2/);
    await site.run('capture');
    assert.ok((await site.read(file, 'utf8')).includes('<meta name="twitter:image:alt" content="Draft cover">'));
    await site.run('check');
});

test('disagreeing and foreign image URLs are repaired without removing another page’s JPEG', async (t) => {
    const site = await fixture(t, '<li><a href="/blog/post/">Post</a></li>');
    const file = 'blog/post/index.html';
    const foreign = `${origin}/blog/media/${originalName}`;
    const local = await site.image('blog/post/media');
    await site.write(file, html(imageTags(foreign).replace(foreign, local)));
    site.git('add', '.');

    await assert.rejects(site.run('check'), /blog\/post\/index\.html:.*must agree/);
    await site.write(file, html(imageTags(foreign)));
    await assert.rejects(site.run('check'), /blog\/post\/index\.html:.*page-owned/);
    await site.run('capture');
    assert.deepEqual(await site.read(`blog/media/${originalName}`), original);
    await site.run('check');
});

test('identical capture keeps the URL and changed capture retires only unreferenced JPEGs', async (t) => {
    const site = await fixture(t, '<li><a href="/blog/post/">Post</a></li>');
    const file = 'blog/post/index.html';
    const image = `blog/post/media/${originalName}`;
    const updatedImage = `blog/post/media/${changedName}`;
    const originalHtml = html(imageTags(await site.image('blog/post/media')));
    await site.write(file, originalHtml);
    await site.write('card/index.html', html('<base href="/blog/post/media/">',
        `<img srcset="${originalName}?size=large 2x">`));
    site.git('add', '.');

    await site.run('capture');
    assert.equal(await site.read(file, 'utf8'), originalHtml);
    assert.deepEqual(await site.read(image), original);
    await assert.rejects(site.read(updatedImage), { code: 'ENOENT' });

    site.imageAdapter.render = async (pathname) => pathname === `/${file}` ? changed : original;
    await site.run('capture');
    assert.ok((await site.read(file, 'utf8')).includes(`${origin}/${updatedImage}`));
    assert.deepEqual(await site.read(updatedImage), changed);
    assert.deepEqual(await site.read(image), original);
    await site.run('check');

    await site.write('card/index.html', html(''));
    await site.run('capture');
    await assert.rejects(site.read(image), { code: 'ENOENT' });
    await site.run('check');
});

test('a failure in a later render leaves all HTML and JPEGs untouched', async (t) => {
    const site = await fixture(t);
    site.git('add', '.');
    const home = await site.read('index.html', 'utf8');
    const about = await site.read('about.html', 'utf8');
    const rendered = [];
    site.imageAdapter.render = async (pathname) => {
        rendered.push(pathname);
        if (pathname === '/index.html') throw new Error('render failed');
        return changed;
    };

    await assert.rejects(site.run('capture'), /render failed/);
    assert.deepEqual(rendered, ['/about.html', '/blog/index.html', '/contact.html', '/index.html']);
    assert.equal(await site.read('about.html', 'utf8'), about);
    assert.equal(await site.read('index.html', 'utf8'), home);
    await assert.rejects(site.read('media/og-about-2cf24dba5fb0.jpg'), { code: 'ENOENT' });
    await site.run('check');
});

test('a publication collision preserves the destination bytes and every working preview', async (t) => {
    const site = await fixture(t);
    const contact = await site.read('contact.html', 'utf8');
    const collision = 'media/og-contact-2cf24dba5fb0.jpg';
    await site.write(collision, 'occupied');
    site.git('add', '.');
    site.imageAdapter.render = async () => changed;

    await assert.rejects(site.run('capture'), /contact\.html: existing JPEG has different bytes/);
    assert.equal(await site.read(collision, 'utf8'), 'occupied');
    assert.equal(await site.read('contact.html', 'utf8'), contact);
    const updatedAbout = await site.read('about.html', 'utf8');
    assert.equal(updatedAbout.match(/og-about-2cf24dba5fb0\.jpg/g)?.length, 2);
    assert.deepEqual(await site.read('media/og-about-2cf24dba5fb0.jpg'), changed);
    await site.run('check');
});

test('capture keeps prior JPEGs referenced from inline CSS', async (t) => {
    const site = await fixture(t);
    await site.write('card/index.html', html('<base href="/media/">',
        `<div style="background: url('${originalName}')"></div>
        <style>body { background: url(og-about-ba7816bf8f01.jpg) }</style>`));
    site.git('add', '.');
    site.imageAdapter.render = async () => changed;

    await site.run('capture');
    assert.deepEqual(await site.read(`media/${originalName}`), original);
    assert.deepEqual(await site.read('media/og-about-ba7816bf8f01.jpg'), original);
    await site.run('check');
});

test('overlapping captures preserve working previews and allow a retry', async (t) => {
    const site = await fixture(t);
    site.git('add', '.');
    let startRender;
    let finishRender;
    const rendering = new Promise((resolve) => { startRender = resolve; });
    const paused = new Promise((resolve) => { finishRender = resolve; });
    site.imageAdapter.render = async () => {
        startRender();
        await paused;
        return changed;
    };

    const first = site.run('capture');
    try {
        await Promise.race([rendering, first]);
        await assert.rejects(runSocialPreviews({
            root: site.root, operation: 'capture', imageAdapter: { render: async () => original },
        }), /Social preview capture lock already exists/);
        await site.run('check');
    } finally {
        finishRender();
        await first;
    }
    await site.run('check');
    site.imageAdapter.render = async () => original;
    await site.run('capture');
    await site.run('check');
});

test('check rejects an Open Graph image carried in noscript', async (t) => {
    const site = await fixture(t);
    const home = await site.read('index.html', 'utf8');
    await site.write('index.html', home.replace(
        '<head>',
        '<head><noscript><meta property="og:image" content="https://evil.example/phish.jpg"></noscript>',
    ));
    site.git('add', '.');
    await assert.rejects(site.run('check'), /index\.html: expected one og:image tag, found 2/);
});

test('the publishing guide captures the Social preview after the final page edits', async () => {
    const skill = await fs.readFile(path.join(__dirname, '../skills/stephens-blog-post/SKILL.md'), 'utf8');
    const workflow = skill.split('## The shape of the work, in order')[1].split('## Voice')[0];
    const capture = workflow.indexOf('node private/og_previews.js --capture');
    for (const edit of ['Add a Sources section', 'Build the required agent-oriented version']) {
        const position = workflow.indexOf(edit);
        assert.ok(position >= 0 && position < capture, 'Capture should follow the final page edits');
    }
});

test('check rejects a body Open Graph image and capture moves it into the head', async (t) => {
    const site = await fixture(t);
    const url = `${origin}/media/${originalName}`;
    const [openGraph, ...otherTags] = imageTags(url).split('\n');
    await site.write('index.html', html(otherTags.join('\n'), openGraph));
    site.git('add', '.');
    await assert.rejects(site.run('check'), /index\.html: expected og:image tag directly in <head>/);
    await site.run('capture');
    const [head, body] = (await site.read('index.html', 'utf8')).split('</head>');
    assert.match(head, /<meta[^>]+property="og:image"/);
    assert.doesNotMatch(body, /<meta[^>]+property="og:image"/);
    await site.run('check');
});

test('capture keeps a JPEG referenced by a noscript fallback', async (t) => {
    const site = await fixture(t);
    const image = `media/${originalName}`;
    await site.write('card/index.html', html('', `<noscript><img src="/${image}"></noscript>`));
    site.git('add', '.');
    site.imageAdapter.render = async () => changed;
    await site.run('capture');
    assert.deepEqual(await site.read(image), original);
    await site.run('check');
});
