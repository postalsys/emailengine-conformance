// Narrowed access tokens and the token API, ported from the second half of EmailEngine's api-routes-smoke integration
// test, which provisioned tokens through EmailEngine's internal token module and read settings from Redis. Here every
// token is minted through POST /v1/tokens and every check is an HTTP answer:
//
// - a token narrowed to groups and actions reaches those and nothing else, never the admin group, and never the
//   privileged settings; a record without a groups axis does not reach the instance sections; a narrowed token can
//   not route a submission through a proxy it names
// - the API refuses an unnarrowed instance-wide token, an admin group, an empty axis or an empty permissions object
// - a minted token's id is the SHA-256 of its value and finds it in the listings; the getter never returns the value;
//   listings filter by account and query and page; an account-bound token lists only its own; the deprecated aliases
// - 404s carry code NotFound, list filters narrow, masked credentials round-trip, and API answers carry the
//   machine-facing security headers
//
// Runs without a license.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { startInstance, type Instance } from '../src/instance.ts';

const BOUND_ACCOUNT = 'smoke-bound-account';

let instance: Instance;

before(async () => {
    instance = await startInstance();
    // the account a bound token names has to exist; its servers are never reached
    const unreachable = { host: '127.0.0.1', port: 1, secure: false, auth: { user: 'bound@example.com', pass: 'secret' } };
    const created = await instance.api('POST', '/v1/account', {
        account: BOUND_ACCOUNT,
        name: 'Bound',
        email: 'bound@example.com',
        imap: unreachable,
        smtp: unreachable
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
});

after(async () => {
    await instance?.stop();
});

interface Answer {
    status: number;
    // the JSON of the answer, read field by field by the assertions
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    body: any;
    headers: Headers;
}

async function call(token: string | null, method: string, path: string, body?: unknown): Promise<Answer> {
    const res = await fetch(instance.baseUrl + path, {
        method,
        headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
    const text = await res.text();
    let parsed: unknown;
    try {
        parsed = text ? JSON.parse(text) : null;
    } catch {
        parsed = text;
    }
    return { status: res.status, body: parsed, headers: res.headers };
}

const root = (method: string, path: string, body?: unknown) => call(instance.token, method, path, body);

async function mint(
    permissions: Record<string, unknown> | null,
    description: string,
    extra: Record<string, unknown> = {}
): Promise<{ token: string; id: string }> {
    const res = await root('POST', '/v1/tokens', { description, scopes: ['api'], ...(permissions ? { permissions } : {}), ...extra });
    assert.equal(res.status, 200, `${description}: ${JSON.stringify(res.body)}`);
    return { token: res.body.token, id: res.body.id };
}

const ALL_ACTIONS = ['read', 'write', 'send', 'destructive'];

test('a narrowed token reaches its groups and actions, never the admin group or the privileged settings', async () => {
    assert.equal((await root('GET', '/v1/stats')).status, 200);
    assert.equal((await root('GET', '/v1/settings?webhooks=true')).status, 200, 'an unnarrowed token is unaffected');

    const diagnostics = (await mint({ groups: ['diagnostics'] }, 'diagnostics only')).token;
    assert.equal((await call(diagnostics, 'GET', '/v1/stats')).status, 200);
    const outside = await call(diagnostics, 'GET', '/v1/blocklists');
    assert.equal(outside.status, 403);
    assert.deepEqual(outside.body.requiredPermission, { action: 'read', group: 'blocklist' });

    const readOnly = (await mint({ actions: ['read'], groups: ['blocklist'] }, 'read-only blocklist')).token;
    assert.equal((await call(readOnly, 'GET', '/v1/blocklists')).status, 200);
    const destructive = await call(readOnly, 'DELETE', '/v1/blocklist/test-list?recipient=nobody@example.com');
    assert.equal(destructive.status, 403);
    assert.equal(destructive.body.requiredPermission.action, 'destructive');

    const everything = (await mint({ actions: ALL_ACTIONS }, 'all actions')).token;
    const widen = await call(everything, 'POST', '/v1/tokens', { account: BOUND_ACCOUNT, description: 'minted by a narrowed token', scopes: ['api'] });
    assert.equal(widen.status, 403, 'a token that could mint tokens could widen itself');
    assert.equal(widen.body.requiredPermission.group, 'admin');
    const providerToken = await call(everything, 'GET', `/v1/account/${BOUND_ACCOUNT}/oauth-token`);
    assert.equal(providerToken.status, 403);
    assert.equal(providerToken.body.requiredPermission.group, 'admin');

    const management = (await mint({ actions: ALL_ACTIONS, groups: ['settings', 'token', 'oauth2'] }, 'all actions, management')).token;
    for (const path of ['/v1/settings?webhookEvents=true', '/v1/tokens', '/v1/oauth2']) {
        assert.equal((await call(management, 'GET', path)).status, 200, path);
    }
    for (const [method, path, body, key] of [
        ['GET', '/v1/settings?scriptEnv=true', undefined, 'scriptEnv'],
        ['GET', '/v1/settings?webhooks=true', undefined, 'webhooks'],
        ['POST', '/v1/settings', { smtpServerAuthEnabled: false }, 'smtpServerAuthEnabled']
    ] as const) {
        const refused = await call(management, method, path, body);
        assert.equal(refused.status, 403, `${method} ${path}`);
        assert.match(refused.body.message, new RegExp(key));
    }
});

test('a record without a groups axis does not reach the sections the split created', async () => {
    const actionsOnly = (await mint({ actions: ['read', 'write'] }, 'actions only')).token;
    assert.equal((await call(actionsOnly, 'GET', '/v1/stats')).status, 200);
    assert.equal((await call(actionsOnly, 'GET', '/v1/blocklists')).status, 200);
    for (const [method, path, group] of [
        ['GET', '/v1/settings?webhookEvents=true', 'settings'],
        ['POST', '/v1/settings', 'settings'],
        ['GET', '/v1/tokens', 'token'],
        ['GET', '/v1/oauth2', 'oauth2'],
        ['GET', '/v1/license', 'license'],
        ['PUT', `/v1/account/${BOUND_ACCOUNT}`, 'provisioning'],
        ['POST', '/v1/verifyAccount', 'provisioning'],
        ['POST', '/v1/autoconfig', 'provisioning']
    ]) {
        const res = await call(actionsOnly, method, path, method === 'GET' ? undefined : {});
        assert.equal(res.status, 403, `${method} ${path}`);
        assert.equal(res.body.requiredPermission.group, group);
    }
    const named = (await mint({ actions: ['read'], groups: ['settings'] }, 'settings named')).token;
    assert.equal((await call(named, 'GET', '/v1/settings?webhookEvents=true')).status, 200);
});

test('a narrowed token can not route a submission through a proxy it names', async () => {
    const sender = (await mint({ actions: ['read', 'send'], groups: ['submit', 'outbox'] }, 'send only')).token;
    const path = '/v1/account/no-such-account/message/AAAAAQAACnA/submit';
    const refused = await call(sender, 'POST', path, { proxy: 'socks5://proxy.example.com:1080' });
    assert.equal(refused.status, 403);
    assert.match(refused.body.message, /connection route/i);
    assert.equal((await call(sender, 'POST', path, {})).status, 404, 'without the proxy, the missing account is what fails');
});

test('the API refuses tokens it must not mint', async () => {
    const refused = async (body: Record<string, unknown>) => (await root('POST', '/v1/tokens', { description: 'refused', scopes: ['api'], ...body })).status;
    assert.equal(await refused({ account: BOUND_ACCOUNT, permissions: { groups: ['admin'] } }), 400, 'the admin group');
    assert.equal(await refused({}), 400, 'an unnarrowed instance-wide token');
    assert.equal(await refused({ permissions: null }), 400, 'permissions: null');
    assert.equal(await refused({ permissions: { actions: [] } }), 400, 'an empty axis');
    assert.equal(await refused({ account: BOUND_ACCOUNT, permissions: {} }), 400, 'an empty permissions object');

    const instanceWide = (await mint({ actions: ['read'], groups: ['diagnostics'] }, 'instance-wide narrowed')).token;
    assert.equal((await call(instanceWide, 'GET', '/v1/stats')).status, 200);
    assert.equal((await call(instanceWide, 'GET', '/v1/blocklists')).status, 403);
    assert.equal((await call(instanceWide, 'GET', '/v1/settings?webhookEvents=true')).status, 403);
});

test('a token id is the SHA-256 of its value, finds it in the listings, and the getter never returns the value', async () => {
    const description = `id round trip ${Date.now()}`;
    const { token, id } = await mint({ actions: ['read'], groups: ['diagnostics'] }, description);
    assert.match(id, /^[0-9a-f]{64}$/);
    assert.equal(id, crypto.createHash('sha256').update(Buffer.from(token, 'hex')).digest('hex'));
    assert.equal((await root('GET', '/v1/tokens')).body.tokens.find((entry: { id: string }) => entry.id === id)?.description, description);

    const byId = await root('GET', `/v1/tokens/${id}`);
    assert.equal(byId.status, 200);
    assert.equal(byId.body.description, description);
    assert.deepEqual(byId.body.permissions, { actions: ['read'], groups: ['diagnostics'] });
    assert.equal(byId.body.account, null);
    assert.ok(!JSON.stringify(byId.body).includes(token), 'the value never comes back');
    assert.equal(byId.body.access?.time, null, 'never used');
    assert.equal((await root('GET', `/v1/tokens/${token}`)).status, 404, 'the value is no id');
    assert.equal((await root('GET', `/v1/tokens/${'a'.repeat(64)}`)).status, 404);

    const rootId = crypto.createHash('sha256').update(Buffer.from(instance.token, 'hex')).digest('hex');
    const listing = (await root('GET', '/v1/tokens')).body.tokens as { id: string }[];
    assert.ok(listing.every(entry => /^[0-9a-f]{64}$/.test(entry.id)));
    assert.ok(
        listing.some(entry => entry.id === rootId),
        'the instance token is listed by its id'
    );
});

test('listings filter by account and query and page, and a bound token lists only its own', async () => {
    const bound = await mint(null, `bound ${Date.now()}`, { account: BOUND_ACCOUNT });
    const all = (await root('GET', '/v1/tokens?pageSize=1000')).body;
    assert.ok(all.tokens.some((entry: { id: string }) => entry.id === bound.id));
    assert.ok(all.tokens.some((entry: { account: string | null }) => entry.account === null));
    const scoped = (await root('GET', `/v1/tokens?account=${BOUND_ACCOUNT}&pageSize=1000`)).body;
    assert.ok(scoped.tokens.length >= 1 && scoped.tokens.every((entry: { account: string }) => entry.account === BOUND_ACCOUNT));
    assert.ok(scoped.total <= all.total);

    const page = (await root('GET', '/v1/tokens?pageSize=1')).body;
    assert.equal(page.tokens.length, 1);
    assert.ok(page.total >= 1 && page.pages >= 1);
    const description = `filter target ${Date.now()}`;
    const target = await mint({ actions: ['read'], groups: ['diagnostics'] }, description);
    const filtered = (await root('GET', `/v1/tokens?query=${encodeURIComponent(description)}`)).body;
    assert.equal(filtered.total, 1);
    assert.equal(filtered.tokens[0].id, target.id);

    const own = await call(bound.token, 'GET', `/v1/tokens?account=${BOUND_ACCOUNT}&pageSize=1000`);
    assert.equal(own.status, 200);
    assert.ok(own.body.tokens.some((entry: { id: string }) => entry.id === bound.id));
    assert.equal((await call(bound.token, 'GET', '/v1/tokens')).status, 403);
    assert.equal((await call(bound.token, 'GET', '/v1/tokens?account=some-other-account')).status, 403);
});

test('the deprecated token aliases still work', async () => {
    const created = await root('POST', '/v1/token', {
        description: `alias ${Date.now()}`,
        scopes: ['api'],
        permissions: { actions: ['read'], groups: ['diagnostics'] }
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const bound = await mint(null, `alias listing ${Date.now()}`, { account: BOUND_ACCOUNT });
    const listed = await root('GET', `/v1/tokens/account/${BOUND_ACCOUNT}`);
    assert.equal(listed.status, 200);
    assert.ok(listed.body.tokens.some((entry: { id: string }) => entry.id === bound.id));
    assert.ok(!Object.hasOwn(listed.body, 'total'), 'the alias keeps the older answer shape');
    const deleted = await root('DELETE', `/v1/token/${created.body.token}`);
    assert.equal(deleted.status, 200);
    assert.equal(deleted.body.deleted, true);
    assert.equal((await root('GET', `/v1/tokens/${created.body.id}`)).status, 404);
});

test('a 404 carries code NotFound, and the list filters narrow', async () => {
    for (const path of ['/v1/outbox/no-such-queue-id', '/v1/logs/no-such-account', '/v1/account/no-such-account/export/exp_000000000000000000000000']) {
        const res = await root('GET', path);
        assert.equal(res.status, 404, path);
        assert.equal(res.body.code, 'NotFound', path);
    }
    for (const path of ['/v1/webhookRoutes', '/v1/oauth2', '/v1/gateways', '/v1/templates']) {
        const res = await root('GET', `${path}?query=nothing-matches-${crypto.randomBytes(4).toString('hex')}`);
        assert.equal(res.status, 200, path);
        assert.equal(res.body.total, 0, path);
    }
});

test('masked credentials round-trip without being destroyed', async () => {
    const WEBHOOK_URL = 'https://smoke-user:smoke-secret@webhook.example.com/hook';
    const MASKED_URL = 'https://******:******@webhook.example.com/hook';
    assert.deepEqual((await root('POST', '/v1/settings', { webhooks: WEBHOOK_URL })).body.updated, ['webhooks']);
    const read = (await root('GET', '/v1/settings?webhooks=true')).body;
    assert.equal(read.webhooks, MASKED_URL);
    const echoed = await root('POST', '/v1/settings', { webhooks: read.webhooks, notifyText: true });
    assert.equal(echoed.status, 200, JSON.stringify(echoed.body));
    assert.deepEqual(echoed.body.updated, ['notifyText'], 'the masked echo is not an update');
    assert.equal((await root('GET', '/v1/settings?webhooks=true')).body.webhooks, MASKED_URL, 'the stored credential is still there');

    const elsewhere = await root('POST', '/v1/settings', { webhooks: 'https://******:******@other.example.com/hook' });
    assert.equal(elsewhere.status, 400, 'a mask over another destination can not be resolved');
    assert.match(elsewhere.body.message, /masked placeholder/);

    const headers = [{ key: 'Authorization', value: 'Bearer smoke-secret' }];
    assert.equal((await root('POST', '/v1/settings', { webhooksCustomHeaders: headers })).status, 200);
    const readHeaders = (await root('GET', '/v1/settings?webhooksCustomHeaders=true')).body.webhooksCustomHeaders;
    assert.equal(readHeaders[0].value, '******');
    const echoedHeaders = await root('POST', '/v1/settings', { webhooksCustomHeaders: readHeaders });
    assert.equal(echoedHeaders.status, 200);
    assert.deepEqual(echoedHeaders.body.updated, [], 'the masked header echo is not an update');
});

test('API answers carry the machine-facing security headers, a rebuilt 401 too', async () => {
    for (const res of [await root('GET', '/v1/settings'), await call(null, 'GET', '/v1/settings')]) {
        assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; frame-ancestors 'none'");
        assert.equal(res.headers.get('x-frame-options'), 'DENY');
        assert.equal(res.headers.get('cache-control'), 'no-store');
    }
    const ok = await root('GET', '/v1/settings');
    assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(ok.headers.get('strict-transport-security'), null, 'no https Service URL');
});
