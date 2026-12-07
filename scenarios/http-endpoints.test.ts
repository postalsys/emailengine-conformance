// The public HTTP endpoints outside /v1, ported from EmailEngine's integration tests (csrf, acme-challenge-route,
// tracking-signature, oauth-apps-listing), which reached into Redis for setup. Here everything goes through HTTP:
//
// - the admin forms are protected by a crumb (CSRF token): a POST without it, or with another value, is a 403
// - the ACME HTTP-01 challenge route: an unknown token is a 404 naming the token and the host, a host that is no
//   domain name or a malformed token is a 400, and nothing asks the CA to authenticate
// - tracking and unsubscribe links verify their signature: a key derived from the service secret per purpose, or the
//   raw secret for links minted before the keys were derived; a forged signature, or one made for another purpose,
//   is refused. The signature format is what mail already sent carries, so every build has to accept it
// - the OAuth2 apps page lists an app with its client id
//
// Runs without a license: these are all served by the API worker.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';

import { startInstance, type Instance } from '../src/instance.ts';

const SERVICE_SECRET = crypto.randomBytes(16).toString('hex');
const ACME_HOST = 'test.example.com';

let instance: Instance;

before(async () => {
    instance = await startInstance({ settings: { serviceSecret: SERVICE_SECRET } });
});

after(async () => {
    await instance?.stop();
});

const get = (path: string) => fetch(instance.baseUrl + path, { redirect: 'manual' });

/** A GET with a Host header of its own, which fetch() does not send */
const getAs = (path: string, host: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> =>
    new Promise((resolve, reject) => {
        const req = http.get(instance.baseUrl + path, { headers: { Host: host } }, res => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', chunk => (text += chunk));
            res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, text }));
        });
        req.on('error', reject);
    });

/** The crumb cookie a response sets */
const crumbOf = (res: Response): string | null => {
    for (const cookie of res.headers.getSetCookie()) {
        const match = /^crumb=([^;]+)/.exec(cookie);
        if (match) {
            return decodeURIComponent(match[1]);
        }
    }
    return null;
};

const postForm = (path: string, form: Record<string, string>, cookie?: string) =>
    fetch(instance.baseUrl + path, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(cookie ? { Cookie: cookie } : {}) },
        body: new URLSearchParams(form)
    });

test('admin forms need the crumb of the page they came from', async () => {
    const page = await get('/admin/login');
    assert.equal(page.status, 200);
    const crumb = crumbOf(page);
    assert.ok(crumb, 'the login page sets a crumb cookie');
    const login = { username: 'admin', password: 'definitely-wrong-password', next: '/admin' };

    assert.equal((await postForm('/admin/login', login)).status, 403, 'no crumb');
    assert.equal((await postForm('/admin/login', { ...login, crumb: 'totally-wrong-value' }, `crumb=${crumb}`)).status, 403, 'another crumb');
    assert.notEqual((await postForm('/admin/login', { ...login, crumb }, `crumb=${crumb}`)).status, 403, 'the matching crumb passes');
});

test('the ACME challenge route answers the CA without authentication', async () => {
    const unknown = await getAs('/.well-known/acme-challenge/no-such-token-exists', ACME_HOST);
    assert.equal(unknown.status, 404, 'reached the handler, not a login redirect');
    assert.ok(!unknown.headers.location);
    assert.match(String(unknown.headers['content-type']), /text\/plain/);
    assert.match(unknown.text, /Unknown challenge/);
    assert.match(unknown.text, /no-such-token-exists/);
    assert.ok(unknown.text.includes(ACME_HOST));

    assert.equal((await get('/.well-known/acme-challenge/probe')).status, 400, 'the host 127.0.0.1 is no domain name');
    assert.equal((await getAs(`/.well-known/acme-challenge/${'a'.repeat(300)}`, ACME_HOST)).status, 400, 'a malformed token');
});

function signBlob(blob: Record<string, unknown>, purpose: 'tracking' | 'unsubscribe' | 'form'): { data: string; sig: string } {
    const data = Buffer.from(JSON.stringify(blob));
    const key = crypto.createHmac('sha256', SERVICE_SECRET).update(`emailengine:signing:${purpose}:v1`).digest();
    return { data: data.toString('base64url'), sig: crypto.createHmac('sha256', key).update(data).digest('base64url') };
}

function signLegacy(blob: Record<string, unknown>): { data: string; sig: string } {
    const data = Buffer.from(JSON.stringify(blob));
    return { data: data.toString('base64url'), sig: crypto.createHmac('sha256', SERVICE_SECRET).update(data).digest('base64url') };
}

const query = (params: { data: string; sig: string }) => '?' + new URLSearchParams(params).toString();
const unsubscribe = (params: { data: string; sig: string }) => postForm('/unsubscribe' + query(params), { 'List-Unsubscribe': 'One-Click' });

test('tracking and unsubscribe links verify their signature', async () => {
    const open = signBlob({ act: 'open', acc: 'sig-test', msg: 'm1' }, 'tracking');
    const ok = await get('/open.gif' + query(open));
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get('content-type') || '', /image\/gif/);
    assert.equal((await get('/open.gif' + query({ data: open.data, sig: 'forged-signature' }))).status, 403);

    const target = 'https://example.com/landing';
    const click = signBlob({ act: 'click', acc: 'sig-test', msg: 'm1', url: target }, 'tracking');
    const redirect = await get('/redirect' + query(click));
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get('location'), target);
    assert.equal((await get('/redirect' + query({ data: click.data, sig: 'forged-signature' }))).status, 403);

    // a non-unsub act stops right after the signature check, so this asserts only the verification
    const noop = signBlob({ act: 'noop', acc: 'sig-test' }, 'unsubscribe');
    assert.notEqual(await (await unsubscribe(noop)).text(), 'data validation failed');
    assert.equal(await (await unsubscribe({ data: noop.data, sig: 'forged-signature' })).text(), 'data validation failed');
});

test('links signed with the raw secret still resolve, and a signature for one purpose does not verify another', async () => {
    assert.equal((await get('/open.gif' + query(signLegacy({ act: 'open', acc: 'sig-test', msg: 'legacy' })))).status, 200);
    assert.notEqual(await (await unsubscribe(signLegacy({ act: 'noop', acc: 'sig-test' }))).text(), 'data validation failed');
    const asTracking = signBlob({ act: 'noop', acc: 'sig-test' }, 'tracking');
    assert.equal(await (await unsubscribe(asTracking)).text(), 'data validation failed');
});

test('the OAuth2 apps page lists an app with its client id', async () => {
    const clientId = `conformance-${crypto.randomBytes(4).toString('hex')}.apps.googleusercontent.com`;
    const created = await instance.api('POST', '/v1/oauth2', {
        provider: 'gmail',
        name: 'Listed app',
        baseScopes: 'imap',
        clientId,
        clientSecret: 'secret',
        redirectUrl: 'http://127.0.0.1:3000/oauth'
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const page = await get('/admin/config/oauth');
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.ok(html.includes(clientId), 'the listing shows the client id');
    assert.ok(html.includes('Client ID'), 'labeled');
});

test('nothing left the machine', () => {
    assert.deepEqual(instance.egress.refused, []);
});
