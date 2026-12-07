// API token scopes, account binding and restrictions, ported from EmailEngine's token-scope integration test, which
// provisioned tokens through EmailEngine's internal token module. Here the scoped and account-bound tokens come from
// the build's CLI (`tokens issue --scope ... --account ...`) and the restricted ones from POST /v1/tokens, the way an
// operator mints them. Runs without a license: the API worker answers all of it.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { startInstance, type Instance } from '../src/instance.ts';

const ACCOUNT = 'scope-test-account';

let instance: Instance;
const tokens: Record<string, string> = {};

before(async () => {
    instance = await startInstance();
    const issue = async (name: string, ...args: string[]) => {
        const result = await instance.cli(['tokens', 'issue', '--description', `scope-test ${name}`, ...args]);
        const token = result.stdout.trim();
        assert.ok(result.status === 0 && /^[0-9a-f]{64}$/.test(token), `${name}: ${result.stderr || result.stdout}`);
        tokens[name] = token;
    };
    await issue('api', '--scope', 'api');
    await issue('smtp', '--scope', 'smtp');
    await issue('metrics', '--scope', 'metrics');
    await issue('account', '--scope', 'api', '--account', ACCOUNT);

    const restricted = async (name: string, restrictions: Record<string, unknown>) => {
        const res = await instance.api('POST', '/v1/tokens', {
            description: `scope-test ${name}`,
            scopes: ['api'],
            permissions: { actions: ['read'] },
            restrictions
        });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        tokens[name] = (res.body as { token: string }).token;
    };
    // the build runs on loopback: an allowlist without it refuses every request this suite makes
    await restricted('ip', { addresses: ['198.51.100.0/24'] });
    await restricted('referrer', { referrers: ['https://allowed.example.com/*'] });
});

after(async () => {
    await instance?.stop();
});

const get = async (path: string, token?: string, headers: Record<string, string> = {}) => {
    const res = await fetch(instance.baseUrl + path, { headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers } });
    const text = await res.text();
    let body: { message?: string; requestedScope?: string; remoteAddress?: string } | null = null;
    try {
        body = JSON.parse(text);
    } catch {
        // not JSON (the metrics page)
    }
    return { status: res.status, text, body, type: res.headers.get('content-type') || '' };
};

test('the api scope reaches the API, an smtp-only token does not', async () => {
    assert.equal((await get('/v1/settings', tokens.api)).status, 200);
    for (const path of ['/v1/settings', '/v1/stats']) {
        const refused = await get(path, tokens.smtp);
        assert.equal(refused.status, 403, path);
        assert.equal(refused.body.message, 'Unauthorized scope');
    }
    assert.equal((await get('/v1/settings', tokens.smtp)).body.requestedScope, 'api');
});

test('the metrics endpoint needs the metrics scope, and the wildcard reaches everything', async () => {
    const allowed = await get('/metrics', tokens.metrics);
    assert.equal(allowed.status, 200);
    assert.match(allowed.type, /text\/plain/);
    const refused = await get('/metrics', tokens.api);
    assert.equal(refused.status, 403);
    assert.doesNotMatch(refused.text, /^# HELP/m, 'no metrics leak in the refusal');
    assert.equal((await get('/metrics')).status, 401);
    assert.equal((await get('/v1/settings', instance.token)).status, 200);
    assert.equal((await get('/metrics', instance.token)).status, 200);
});

test('address and referrer restrictions refuse what they do not list', async () => {
    // a narrowed token names no instance section, so these read the account list, which only the restriction refuses
    const byAddress = await get('/v1/accounts', tokens.ip);
    assert.equal(byAddress.status, 403);
    assert.equal(byAddress.body.message, 'Unauthorized address');
    assert.ok(byAddress.body.remoteAddress, 'the refused address is named');

    for (const headers of [{}, { Referer: 'https://evil.example.net/page' }]) {
        const refused = await get('/v1/accounts', tokens.referrer, headers);
        assert.equal(refused.status, 403);
        assert.equal(refused.body.message, 'Unauthorized referrer');
    }
    assert.equal((await get('/v1/accounts', tokens.referrer, { Referer: 'https://allowed.example.com/dashboard' })).status, 200);
});

test('an account-bound token reaches its own account only', async () => {
    for (const path of ['/v1/account/some-other-account/mailboxes', '/v1/settings']) {
        const refused = await get(path, tokens.account);
        assert.equal(refused.status, 403, path);
        assert.equal(refused.body.message, 'Unauthorized account');
    }
    const own = await get(`/v1/account/${ACCOUNT}/mailboxes`, tokens.account);
    assert.notEqual(own.status, 401);
    assert.notEqual(own.body?.message, 'Unauthorized account');
});

test('a caller without a credential can not mint a token, even with tokens disabled', async () => {
    // disableTokens is switched on where operators switch it: the security page, with "Enable tokens" unchecked
    const page = await fetch(`${instance.baseUrl}/admin/config/security`);
    const crumb = /name="crumb"[^>]*value="([^"]+)"/.exec(await page.text())?.[1] as string;
    const cookie = page.headers
        .getSetCookie()
        .map(value => value.split(';')[0])
        .join('; ');
    const saved = await fetch(`${instance.baseUrl}/admin/config/security`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
        body: new URLSearchParams({ crumb })
    });
    assert.ok(saved.status === 302 || saved.status === 200, `the security page saved (${saved.status})`);
    const apiToken = tokens.api;
    const mint = (headers: Record<string, string>) =>
        fetch(`${instance.baseUrl}/v1/tokens`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify({ account: ACCOUNT, description: 'mint attempt', scopes: ['api'] })
        });
    const anonymous = await mint({});
    assert.equal(anonymous.status, 403);
    assert.match(((await anonymous.json()) as { message: string }).message, /unauthenticated/i);
    assert.equal((await mint({ Authorization: `Bearer ${apiToken}` })).status, 404, 'a real token passes the gate; the missing account is what fails');
});
