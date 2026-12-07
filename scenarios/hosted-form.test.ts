// The hosted account setup form, ported from EmailEngine's hosted-form integration test: the signed blob (and its
// single-use nonce) every step needs, the probe budget per blob, single account creation per nonce, the expected
// identity pin, and the re-rendered form after a validation error. Every connection it tests goes to a closed local
// port, so nothing is reached. Not ported yet: the steps that depend on autodiscovery resolving a real domain
// (skipping the server settings, the OAuth2 offer for a recognized mailbox), which need a resolver the suite controls.
// Runs without a license: the form is served by the API worker.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { startInstance, type Instance } from '../src/instance.ts';

const SERVICE_SECRET = crypto.randomBytes(16).toString('hex');

let instance: Instance;

before(async () => {
    instance = await startInstance({ settings: { serviceSecret: SERVICE_SECRET } });
});

after(async () => {
    await instance?.stop();
});

const closedPorts = {
    imap_auth_user: 'user@example.com',
    imap_auth_pass: 'secret',
    imap_host: '127.0.0.1',
    imap_port: '1',
    imap_secure: 'false',
    smtp_auth_user: 'user@example.com',
    smtp_auth_pass: 'secret',
    smtp_host: '127.0.0.1',
    smtp_port: '1',
    smtp_secure: 'false'
};
const serverFields: Record<string, string> = { email: 'user@example.com', imap_disabled: 'false', ...closedPorts };

const nonce = () => crypto.randomBytes(16).toString('base64url');

function signForm(blob: Record<string, unknown>): { data: string; sig: string } {
    const data = Buffer.from(JSON.stringify(blob));
    const key = crypto.createHmac('sha256', SERVICE_SECRET).update('emailengine:signing:form:v1').digest();
    return { data: data.toString('base64url'), sig: crypto.createHmac('sha256', key).update(data).digest('base64url') };
}

/** The entities the form pages write */
const decode = (html: string) =>
    html
        .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
        .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
        .replace(/&quot;/g, '"')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');

/** A browser: the crumb cookie of the login page, sent back with every form */
async function browser() {
    const page = await fetch(`${instance.baseUrl}/admin/login`);
    const cookies = page.headers.getSetCookie().map(value => value.split(';')[0]);
    const crumb = decodeURIComponent((cookies.find(cookie => cookie.startsWith('crumb=')) || '').slice('crumb='.length));
    assert.ok(crumb, 'the login page sets a crumb cookie');
    const cookie = cookies.join('; ');
    const post = async (path: string, body: Record<string, string> | URLSearchParams, json = false) => {
        const res = await fetch(instance.baseUrl + path, {
            method: 'POST',
            redirect: 'manual',
            headers: { Cookie: cookie, 'Content-Type': json ? 'application/json' : 'application/x-www-form-urlencoded' },
            body: json ? JSON.stringify(body) : body instanceof URLSearchParams ? body : new URLSearchParams(body)
        });
        const text = await res.text();
        return { status: res.status, text, json: () => JSON.parse(text) };
    };
    return { crumb, post };
}

const accountIdOf = (html: string) => /account=([^&"'<>\s]+)/.exec(decode(html))?.[1] || null;

test('a form link needs a Service URL, and asking without one is a conflict, not a server fault', async () => {
    const res = await instance.api('POST', '/v1/authentication/form', {
        account: 'no-url',
        name: 'No URL',
        email: 'no-url@example.com',
        redirectUrl: 'https://app.example.com/done'
    });
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal((res.body as { code: string }).code, 'MissingServiceURLSetup');
});

test('the connection test needs a signed blob with a nonce', async () => {
    const { crumb, post } = await browser();
    assert.equal((await post('/accounts/new/imap/test', { crumb, ...closedPorts }, true)).status, 400, 'no blob');
    const forged = Buffer.from(JSON.stringify({ account: 'x', n: nonce(), t: Date.now() })).toString('base64url');
    assert.equal((await post('/accounts/new/imap/test', { crumb, data: forged, sig: 'wrongsignature', ...closedPorts }, true)).status, 403, 'a bad signature');

    const signed = signForm({ account: 'signed', email: 'user@example.com', n: nonce(), t: Date.now() });
    const tested = await post('/accounts/new/imap/test', { crumb, ...signed, ...closedPorts }, true);
    assert.equal(tested.status, 200, tested.text);
    assert.equal(tested.json().imap?.success, false, 'the test ran, against a closed port');

    const noNonce = signForm({ account: 'no-nonce', email: 'user@example.com' });
    assert.equal((await post('/accounts/new/imap/test', { crumb, ...noNonce, ...closedPorts }, true)).status, 403);
    assert.equal((await post('/accounts/new/imap/server', { crumb, ...noNonce, ...serverFields })).status, 403);
    assert.equal((await post('/accounts/new/imap', { crumb, ...noNonce, email: 'user@example.com', password: 'secret' })).status, 403);
});

test('a blob has a probe budget, shared across the endpoints and its own for every nonce', { timeout: 120000 }, async () => {
    const { crumb, post } = await browser();
    const blob = signForm({ account: 'probe-cap', email: 'user@example.com', n: nonce(), t: Date.now() });
    let capped = false;
    for (let i = 0; i < 200 && !capped; i++) {
        const res = await post('/accounts/new/imap/test', { crumb, ...blob, ...closedPorts }, true);
        if (res.status === 429) {
            capped = true;
        } else {
            assert.equal(res.status, 200, `probe ${i + 1} is under the cap`);
        }
    }
    assert.ok(capped, 'probes past the cap answer 429');
    assert.equal(
        (await post('/accounts/new/imap', { crumb, ...blob, email: 'user@example.com', password: 'secret' })).status,
        429,
        'the autodetect step shares the budget'
    );
    const fresh = signForm({ account: 'probe-cap-fresh', email: 'user@example.com', n: nonce(), t: Date.now() });
    assert.notEqual((await post('/accounts/new/imap/test', { crumb, ...fresh, ...closedPorts }, true)).status, 429);
});

test('a nonce creates an account once, concurrent or repeated', async () => {
    const { crumb, post } = await browser();
    const fields = { crumb, ...signForm({ n: nonce(), t: Date.now(), redirectUrl: 'https://example.com/done' }), ...serverFields };
    const responses = await Promise.all([0, 1, 2].map(() => post('/accounts/new/imap/server', fields)));
    const statuses = responses.map(res => res.status).sort();
    assert.deepEqual(statuses, [200, 403, 403], 'one succeeds, the others are replays');
    const id = accountIdOf(responses.find(res => res.status === 200)!.text);
    assert.ok(id);
    assert.equal((await instance.api('GET', `/v1/account/${id}`)).status, 200);

    const again = { crumb, ...signForm({ n: nonce(), t: Date.now(), redirectUrl: 'https://example.com/done' }), ...serverFields };
    assert.equal((await post('/accounts/new/imap/server', again)).status, 200);
    assert.equal((await post('/accounts/new/imap/server', again)).status, 403, 'the same signed URL again');
});

test('an expected identity is enforced on the IMAP arm and pinned to the account', async () => {
    const { crumb, post } = await browser();
    const submit = (blob: Record<string, unknown>, overrides: Record<string, string> = {}) =>
        post('/accounts/new/imap/server', { crumb, ...signForm({ n: nonce(), t: Date.now(), ...blob }), ...serverFields, ...overrides });

    const matching = await submit({ expectedEmail: 'user@example.com', redirectUrl: 'https://example.com/done' });
    assert.equal(matching.status, 200, matching.text);
    const id = accountIdOf(matching.text);
    assert.equal(((await instance.api('GET', `/v1/account/${id}`)).body as { expectedEmail: string }).expectedEmail, 'user@example.com');

    const mismatch = 'identity-mismatch';
    const refused = await submit(
        { account: mismatch, expectedEmail: 'owner@example.com', redirectUrl: 'https://example.com/done' },
        { email: 'someone-else@example.com' }
    );
    assert.equal(refused.status, 403);
    assert.equal((await instance.api('GET', `/v1/account/${mismatch}`)).status, 404, 'no account was created');
    const html = decode(refused.text);
    assert.match(html, /owner@example\.com/);
    assert.match(html, /someone-else@example\.com/);
    assert.match(html, /href="\/accounts\/new\?data=[^"]+&sig=[^"]+&type=imap"/, 'a way back into the form');
    assert.ok(!/example\.com\/done/.test(html), 'no redirect to the calling application');

    const stored = 'identity-stored';
    const unreachable = { auth: { user: 'owner@example.com', pass: 'secret' }, host: '127.0.0.1', port: 1, secure: false };
    const created = await instance.api('POST', '/v1/account', {
        account: stored,
        name: 'Pinned',
        email: 'owner@example.com',
        expectedEmail: 'owner@example.com',
        imap: unreachable,
        smtp: unreachable
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal((await submit({ account: stored }, { email: 'someone-else@example.com' })).status, 403, 'a stored pin applies to a link without one');
    assert.equal((await instance.api('PUT', `/v1/account/${stored}`, { expectedEmail: null })).status, 200);
    assert.equal((await submit({ account: stored }, { email: 'someone-else@example.com' })).status, 200, 'cleared, it accepts');

    const page1 = await post('/accounts/new/imap', {
        crumb,
        ...signForm({ expectedEmail: 'owner@example.com', n: nonce(), t: Date.now() }),
        email: 'someone-else@example.com',
        password: 'secret'
    });
    assert.equal(page1.status, 403, 'refused before autodiscovery runs');
});

test('a validation error re-renders the form with the signed blob and the submitted choices', async () => {
    const { crumb, post } = await browser();
    const blob = signForm({ n: nonce(), t: Date.now(), redirectUrl: 'https://example.com/done' });
    const rerendered = (await post('/accounts/new/imap/server', { crumb, ...blob, ...serverFields, email: 'not-a-valid-email' })).text;
    assert.ok(rerendered.includes(`value="${blob.data}"`), 'the blob survives');
    assert.ok(rerendered.includes(`value="${blob.sig}"`), 'the signature survives');
    assert.ok(!rerendered.includes('value="secret"'), 'the password is not echoed');

    const checked = (html: string, id: string) => new RegExp(`id="${id}"[^>]*\\bchecked\\b`).test(html);
    const render = async (secure: string) =>
        (
            await post('/accounts/new/imap/server', {
                crumb,
                ...signForm({ n: nonce(), t: Date.now() }),
                ...serverFields,
                email: 'not-a-valid-email',
                imap_secure: secure,
                smtp_secure: secure
            })
        ).text;
    const off = await render('false');
    assert.ok(!checked(off, 'imap_secure') && !checked(off, 'smtp_secure'));
    const on = await render('true');
    assert.ok(checked(on, 'imap_secure') && checked(on, 'smtp_secure'));
    const invalid = await render('no');
    assert.ok(!checked(invalid, 'imap_secure') && !checked(invalid, 'smtp_secure'), 'a value that does not coerce is not checked');

    const twice = signForm({ n: nonce(), t: Date.now() });
    const body = new URLSearchParams();
    body.append('crumb', crumb);
    body.append('data', twice.data);
    body.append('data', twice.data);
    body.append('sig', twice.sig);
    for (const [key, value] of Object.entries(serverFields)) {
        body.append(key, value);
    }
    const duplicated = (await post('/accounts/new/imap/server', body)).text;
    assert.ok(!duplicated.includes(`value="${twice.data},${twice.data}"`), 'a duplicated field is not echoed as a list');
});

test('nothing left the machine', () => {
    assert.deepEqual(instance.egress.refused, []);
});
