// The admin Content-Security-Policy as a browser enforces it, ported from EmailEngine's pages-security-headers e2e spec
// (its header checks are in scenarios/security-headers and its golden). Only a browser shows the policy holding while
// the pages run: every parameterless admin page of the surface is opened, and on each one every inline script carries
// the nonce the header names, no stylesheet is injected as a <style> element (the policy admits only nonced ones), and
// nothing is refused, which the browser reports as a console error. The original covered the dashboard and the branding
// page's editors; this covers every page. Runs without a license.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { startInstance, type Instance } from '../src/instance.ts';
import { openAdminBrowser, type AdminBrowser } from '../src/fixtures/browser.ts';

const SURFACE = JSON.parse(readFileSync(new URL('../fixtures/emailengine/surface.json', import.meta.url), 'utf8')) as {
    routes: { method: string; path: string }[];
};
// the admin pages a browser can open without an id; logout ends the session and login is the public layout
const PAGES = SURFACE.routes
    .filter(route => route.method === 'GET' && route.path.startsWith('/admin') && !route.path.includes('{'))
    .map(route => route.path)
    .filter(path => !/\/(logout|login|changes|swagger)\b|\.(txt|json|js)$/.test(path))
    .sort();

let instance: Instance;
let browser: AdminBrowser;

before(async () => {
    instance = await startInstance();
    browser = await openAdminBrowser(instance.baseUrl);
});

after(async () => {
    await browser?.close();
    await instance?.stop();
});

test('every admin page runs under its nonce, injects no stylesheet and has nothing refused', { timeout: 300000 }, async () => {
    assert.ok(PAGES.length > 20, `${PAGES.length} pages`);
    const page = await browser.page();
    const problems: string[] = [];
    const checked: string[] = [];
    for (const path of PAGES) {
        const before = browser.errors.length;
        const response = await page.goto(path, { waitUntil: 'load' });
        if (!response || response.status() !== 200 || !(response.headers()['content-type'] || '').startsWith('text/html')) {
            continue;
        }
        const nonce = /'nonce-([A-Za-z0-9_-]+)'/.exec(response.headers()['content-security-policy'] || '')?.[1];
        if (!nonce) {
            problems.push(`${path}: no nonce in the policy`);
            continue;
        }
        checked.push(path);
        const found = (await page.evaluate(`({
            inline: [...document.querySelectorAll('script:not([src])')].map(script => script.nonce),
            styles: document.querySelectorAll('style').length
        })`)) as { inline: string[]; styles: number };
        if (found.inline.some(value => value !== nonce)) {
            problems.push(`${path}: an inline script without the header's nonce`);
        }
        if (found.styles) {
            problems.push(`${path}: ${found.styles} <style> element(s)`);
        }
        for (const error of browser.errors.slice(before)) {
            problems.push(`${path}: ${error.slice(0, 200)}`);
        }
    }
    // most pages answer 200 on a fresh instance; one that redirects or refuses is not an HTML page to check
    assert.ok(checked.length >= PAGES.length * 0.8, `${checked.length} of ${PAGES.length} pages were HTML pages to check`);
    assert.deepEqual(problems, [], `pages that break the policy:\n  ${problems.join('\n  ')}`);
});
