// Check committed social previews: node private/og_previews.js
// Recapture from this checkout: node private/og_previews.js --capture
// Requires the Playwright Chromium installed for private/package.json.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');
const { runSocialPreviews } = require('./social_previews');

const root = path.resolve(__dirname, '..');

async function previewServer() {
    const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript',
        '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
    const server = http.createServer(async (request, response) => {
        try {
            const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
            let file = path.resolve(root, '.' + pathname);
            if (file !== root && !file.startsWith(root + path.sep)) throw new Error('outside document root');
            if ((await fs.stat(file)).isDirectory()) file = path.join(file, 'index.html');
            response.setHeader('Content-Type', types[path.extname(file)] || 'application/octet-stream');
            response.end(await fs.readFile(file));
        } catch {
            response.writeHead(404).end();
        }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

function chromiumImages(context, baseUrl) {
    let inspectionPage;
    async function inspect(pathname) {
        const imageUrl = baseUrl + pathname;
        const response = await context.request.get(imageUrl);
        const status = response.status();
        const contentType = response.headers()['content-type'];
        const bytes = await response.body();
        if (status !== 200 || !contentType?.startsWith('image/jpeg')) return { status, contentType, bytes };
        if (!inspectionPage) {
            inspectionPage = await context.newPage();
            await inspectionPage.goto(baseUrl + '/');
        }
        const pixels = await inspectionPage.evaluate(async (url) => {
            const img = new Image();
            img.src = url;
            await img.decode();
            const canvas = document.createElement('canvas');
            canvas.width = img.width;
            canvas.height = img.height;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0);
            const data = ctx.getImageData(0, 0, img.width, img.height).data;
            // JPEG compression moves channels slightly. Count near-colors, not exact RGB equality.
            const retired = [[155, 77, 36], [239, 233, 223]];
            const fractions = retired.map((rgb) => {
                let matches = 0;
                for (let i = 0; i < data.length; i += 4) {
                    const distance = rgb.reduce((sum, value, channel) => sum + Math.abs(data[i + channel] - value), 0);
                    if (distance <= 10) matches++;
                }
                return matches / (img.width * img.height);
            });
            return { width: img.width, height: img.height, fractions };
        }, imageUrl);
        return { status, contentType, bytes, ...pixels };
    }

    async function render(pathname) {
        const page = await context.newPage();
        try {
            const response = await page.goto(baseUrl + pathname, { waitUntil: 'load' });
            assert.equal(response.status(), 200, pathname);
            await page.evaluate(async () => {
                await document.fonts.ready;
                await Promise.all([...document.images].filter((image) => {
                    const rect = image.getBoundingClientRect();
                    return rect.top < innerHeight && rect.bottom > 0;
                }).map((image) => image.decode()));
            });
            const palette = await page.evaluate(() => {
                const css = getComputedStyle(document.documentElement);
                return [css.getPropertyValue('--brand').trim(), css.getPropertyValue('--surface').trim()];
            });
            assert.deepEqual(palette, ['#215239', '#fcfdfc'], `${pathname}: capture Palette P2`);
            return await page.screenshot({ type: 'jpeg', quality: 90, animations: 'disabled' });
        } finally {
            await page.close();
        }
    }

    return { inspect, render };
}

async function main() {
    const { server, baseUrl } = await previewServer();
    let browser;
    try {
        browser = await chromium.launch();
        const context = await browser.newContext({
            viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1,
            colorScheme: 'light', reducedMotion: 'reduce',
        });
        const capture = process.argv.includes('--capture');
        // Load real webfonts for captures; analytics, widgets and opt-in runtimes are unnecessary.
        const fontHosts = new Set(['fonts.googleapis.com', 'fonts.gstatic.com', 'cdn.jsdelivr.net']);
        await context.route((url) => url.origin !== baseUrl && !(capture && fontHosts.has(url.hostname)),
            (route) => route.abort());
        const imageAdapter = chromiumImages(context, baseUrl);
        if (capture) {
            const captured = await runSocialPreviews({ root, operation: 'capture', imageAdapter });
            for (const { file, pathname } of captured) console.log(`Captured ${file} → ${pathname}`);
        }
        const checked = await runSocialPreviews({ root, operation: 'check', imageAdapter });
        for (const file of checked) {
            console.log(`PASS ${file}: paired tags, HTTP 200 JPEG, fingerprint, 1200x630, no retired palette`);
        }
        console.log(`All ${checked.length} social previews passed.`);
    } finally {
        if (browser) await browser.close();
        await new Promise((resolve) => server.close(resolve));
    }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
