// The admin pages, ported from EmailEngine's ui-routes-smoke integration test. The pages come from the committed route
// list (fixtures/emailengine/surface.json): every parameterless GET of the admin surface must be registered (no 404)
// and must not crash (below 500). Every admin page carries a Content-Security-Policy whose nonce its inline scripts use
// (each response its own nonce), every script tag opts out of Cloudflare's Rocket Loader, a public page gets the
// relaxed, frameable policy, the locale cookie follows the instance scheme, and static assets carry no policy.
// Runs without a license.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { startInstance, type Instance } from '../src/instance.ts';

interface SurfaceRoute {
    method: string;
    path: string;
    surface: string;
    conditional?: string;
}

const surface = JSON.parse(readFileSync(new URL('../fixtures/emailengine/surface.json', import.meta.url), 'utf8')) as { routes: SurfaceRoute[] };
const PAGES = [
    ...surface.routes
        .filter(route => route.method === 'GET' && route.surface === 'admin' && !route.conditional && !route.path.includes('{'))
        .map(route => route.path),
    // the queue pages, one per queue
    '/admin/queues/notify',
    '/admin/queues/submit',
    '/admin/queues/export'
];

const SCRIPT_TAG = /<script\b([^>]*)>/gi;
const EXECUTABLE_TYPES = new Set(['', 'text/javascript', 'application/javascript', 'module']);
const NONCE = /'nonce-([A-Za-z0-9_-]+)'/;

const scriptTags = (html: string) => [...html.matchAll(SCRIPT_TAG)].map(match => match[1]);
const inlineScripts = (html: string) =>
    scriptTags(html)
        .filter(attrs => !/\ssrc\s*=/i.test(attrs))
        .filter(attrs => EXECUTABLE_TYPES.has(((/\btype\s*=\s*["']([^"']*)["']/i.exec(attrs) || [])[1] || '').trim().toLowerCase()));

let instance: Instance;

before(async () => {
    instance = await startInstance();
});

after(async () => {
    await instance?.stop();
});

const get = (path: string) => fetch(instance.baseUrl + path, { redirect: 'manual', signal: AbortSignal.timeout(15000) });

test('every parameterless admin page is registered and does not crash', async () => {
    assert.ok(PAGES.length > 40, `the route list names the admin pages (${PAGES.length})`);
    for (const path of PAGES) {
        const res = await get(path);
        await res.arrayBuffer();
        assert.notEqual(res.status, 404, `GET ${path} is not registered`);
        assert.ok(res.status < 500, `GET ${path} answered ${res.status}`);
    }
});

test('every admin page carries a policy whose nonce its inline scripts use', async () => {
    const nonces = new Set<string>();
    for (const path of PAGES.filter(page => page.startsWith('/admin'))) {
        const res = await get(path);
        const html = await res.text();
        const csp = res.headers.get('content-security-policy');
        assert.ok(csp, `GET ${path} (${res.status}) has a policy`);
        assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN', path);
        assert.equal(res.headers.get('cache-control'), 'no-store', path);
        if (res.status !== 200 || !/text\/html/.test(res.headers.get('content-type') || '')) {
            continue;
        }
        if (/'unsafe-inline'/.test((/script-src ([^;]+)/.exec(csp) || [])[1] || '')) {
            // a page rendered with the public layout (an error page) gets the relaxed policy
            assert.match(csp, /frame-ancestors 'self'/, path);
            continue;
        }
        const nonce = NONCE.exec(csp);
        assert.ok(nonce, `GET ${path} names a nonce: ${csp}`);
        nonces.add(nonce[1]);
        for (const attrs of inlineScripts(html)) {
            assert.match(attrs, new RegExp(`\\bnonce="${nonce[1]}"`), `GET ${path}: <script${attrs}> carries the header nonce`);
        }
        for (const attrs of scriptTags(html)) {
            assert.match(attrs, /\bdata-cfasync="false"/, `GET ${path}: <script${attrs}> opts out of Rocket Loader`);
        }
    }
    assert.ok(nonces.size > 1, 'every response has a nonce of its own');
});

test('a public page gets the relaxed policy and stays frameable', async () => {
    const res = await get('/accounts/new');
    await res.arrayBuffer();
    const csp = res.headers.get('content-security-policy') || '';
    assert.match(csp, /script-src 'self' https: 'unsafe-inline'/);
    assert.doesNotMatch(csp, /nonce|frame-ancestors/);
    assert.equal(res.headers.get('x-frame-options'), null);
    assert.notEqual(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
});

test('the locale cookie follows the instance scheme, and static assets carry no policy', async () => {
    const login = await get('/admin/login?locale=en');
    await login.arrayBuffer();
    const locale = login.headers.getSetCookie().find(cookie => cookie.startsWith('locale='));
    assert.ok(locale, 'the locale cookie is set from the query argument');
    assert.doesNotMatch(locale, /;\s*Secure/i, 'not Secure on a plain http instance');
    assert.match(locale, /;\s*HttpOnly/i);

    const asset = await get('/static/js/app.js');
    await asset.arrayBuffer();
    assert.equal(asset.status, 200);
    assert.equal(asset.headers.get('content-security-policy'), null);
    assert.equal(asset.headers.get('x-content-type-options'), 'nosniff');
});
