// Access tokens end to end, ported from EmailEngine's token-matrix integration test, which used a live Ethereal mailbox
// and minted its limited root tokens straight into the store. ImapKit stands in for the mailbox, and the root tokens
// are provisioned the way an operator does it by hand (src/fixtures/root-token.ts). Every other token is minted
// through POST /v1/tokens, the way a customer mints one, and then used. Each axis a token can be narrowed on gets a
// request the token must be allowed to make and the smallest change to the token (or the request) that must be
// refused: one action or one section further, another account, a neighbouring address, a look-alike referrer, one
// request or one message past the limit, a second past the expiry.
//
// Probes are chosen so an allowed request changes nothing: a malformed payload (validation runs after authentication,
// so a 400 means the token got through), an id that does not exist, or a read. Needs running workers.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { provisionRootToken } from '../src/fixtures/root-token.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the workers';

const ACCOUNT = 'token-matrix';
const OTHER = 'token-matrix-other';
const MISSING = 'token-matrix-missing';
const NO_SUCH_ID = 'token-matrix-no-such-id';
const ACTIONS = ['read', 'write', 'send', 'destructive'];

// answers, read field by field by the assertions
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

interface Answer {
    status: number;
    body: Json;
    headers: Headers;
}

interface Probe {
    method: string;
    path: string;
    url: string;
    body?: unknown;
    action?: string;
    group?: string;
}

// One request per (action, group) cell that has a side-effect-free form. The cell each probe sits in is read from the
// live /swagger.json before anything is minted, so the table cannot drift from the route map
const PROBES: Probe[] = [
    { method: 'GET', path: '/v1/accounts', url: '/v1/accounts' },
    { method: 'GET', path: '/v1/account/{account}', url: `/v1/account/${ACCOUNT}` },
    { method: 'DELETE', path: '/v1/account/{account}', url: `/v1/account/${MISSING}` },
    { method: 'PUT', path: '/v1/account/{account}', url: `/v1/account/${ACCOUNT}`, body: { imap: 'not an object' } },
    { method: 'GET', path: '/v1/account/{account}/mailboxes', url: `/v1/account/${ACCOUNT}/mailboxes` },
    { method: 'POST', path: '/v1/account/{account}/mailbox', url: `/v1/account/${ACCOUNT}/mailbox`, body: {} },
    { method: 'DELETE', path: '/v1/account/{account}/mailbox', url: `/v1/account/${ACCOUNT}/mailbox` },
    { method: 'GET', path: '/v1/account/{account}/messages', url: `/v1/account/${ACCOUNT}/messages?path=INBOX&pageSize=1` },
    { method: 'PUT', path: '/v1/account/{account}/message/{message}', url: `/v1/account/${ACCOUNT}/message/AAAAAQAAAAE`, body: { flags: 'x' } },
    { method: 'PUT', path: '/v1/account/{account}/messages/delete', url: `/v1/account/${ACCOUNT}/messages/delete`, body: {} },
    { method: 'POST', path: '/v1/account/{account}/submit', url: `/v1/account/${ACCOUNT}/submit`, body: { to: 'not a list' } },
    { method: 'GET', path: '/v1/templates', url: '/v1/templates' },
    { method: 'POST', path: '/v1/templates/template', url: '/v1/templates/template', body: {} },
    { method: 'DELETE', path: '/v1/templates/template/{template}', url: `/v1/templates/template/${NO_SUCH_ID}` },
    { method: 'GET', path: '/v1/settings', url: '/v1/settings' },
    { method: 'POST', path: '/v1/settings', url: '/v1/settings', body: { webhooksEnabled: 'maybe' } },
    { method: 'GET', path: '/v1/stats', url: '/v1/stats' },
    { method: 'GET', path: '/v1/outbox', url: '/v1/outbox' },
    { method: 'DELETE', path: '/v1/outbox/{queueId}', url: `/v1/outbox/${NO_SUCH_ID}` },
    { method: 'GET', path: '/v1/tokens', url: '/v1/tokens' },
    { method: 'GET', path: '/v1/gateways', url: '/v1/gateways' },
    { method: 'DELETE', path: '/v1/gateway/{gateway}', url: `/v1/gateway/${NO_SUCH_ID}` },
    { method: 'POST', path: '/v1/account', url: '/v1/account', body: {} },
    { method: 'GET', path: '/v1/blocklists', url: '/v1/blocklists' },
    { method: 'GET', path: '/v1/oauth2', url: '/v1/oauth2' },
    { method: 'POST', path: '/v1/oauth2', url: '/v1/oauth2', body: {} },
    { method: 'GET', path: '/v1/account/{account}/exports', url: `/v1/account/${ACCOUNT}/exports` },
    { method: 'DELETE', path: '/v1/account/{account}/export/{exportId}', url: `/v1/account/${ACCOUNT}/export/${NO_SUCH_ID}` },
    { method: 'GET', path: '/v1/logs/{account}', url: `/v1/logs/${ACCOUNT}` },
    { method: 'GET', path: '/v1/webhookRoutes', url: '/v1/webhookRoutes' },
    { method: 'POST', path: '/v1/webhookRoutes', url: '/v1/webhookRoutes', body: {} },
    { method: 'DELETE', path: '/v1/webhookRoutes/webhookRoute/{webhookRoute}', url: `/v1/webhookRoutes/webhookRoute/${NO_SUCH_ID}` },
    { method: 'GET', path: '/v1/webhooks/failed', url: '/v1/webhooks/failed' },
    { method: 'GET', path: '/v1/license', url: '/v1/license' }
];

let imapkit: ImapKit;
let instance: Instance;
let ownAddress = '';
let storedMessage = '';
let grantable: string[] = [];
const marker = crypto.randomBytes(4).toString('hex');

async function call(token: string, method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
    const res = await fetch(instance.baseUrl + url, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
    const text = await res.text();
    let parsed: Json;
    try {
        parsed = text ? JSON.parse(text) : {};
    } catch {
        parsed = { text };
    }
    return { status: res.status, body: parsed, headers: res.headers };
}

const probeAs = (token: string, probe: Probe) => call(token, probe.method, probe.url, probe.body);
const get = (token: string, url: string, headers?: Record<string, string>) => call(token, 'GET', url, undefined, headers);
const submit = (token: string, payload: unknown) => call(token, 'POST', `/v1/account/${ACCOUNT}/submit`, payload);
const describe = (res: Answer) => `${res.status} ${JSON.stringify(res.body)}`;

// Authentication let the request through: whatever the handler made of it, it was not a refusal
function assertAllowed(res: Answer, label: string) {
    assert.ok(![401, 403, 429].includes(res.status), `${label}: expected the token to be let through, got ${describe(res)}`);
}

function assertQueued(res: Answer, label: string) {
    assert.equal(res.status, 200, `${label}: ${describe(res)}`);
    assert.ok(res.body.queueId, `${label} was queued: ${describe(res)}`);
}

function assertRefused(res: Answer, label: string, status: number, message?: string) {
    assert.equal(res.status, status, `${label}: expected ${status}, got ${describe(res)}`);
    if (message) {
        assert.equal(res.body.message, message, `${label}: ${describe(res)}`);
    }
}

async function mint(payload: Json, creator = instance.token): Promise<string> {
    const res = await call(creator, 'POST', '/v1/tokens', { description: `token matrix ${marker}`, scopes: ['api'], ...payload });
    assert.equal(res.status, 200, `mint ${JSON.stringify(payload)}: ${describe(res)}`);
    return res.body.token;
}

async function mintRefused(payload: Json, status: number, creator = instance.token): Promise<Answer> {
    const res = await call(creator, 'POST', '/v1/tokens', { description: `token matrix ${marker}`, scopes: ['api'], ...payload });
    assert.equal(res.status, status, `mint ${JSON.stringify(payload)} should be refused with ${status}: ${describe(res)}`);
    return res;
}

before(async () => {
    if (skip) {
        return;
    }
    imapkit = await startImapKit({ users: 1, userPattern: 'user{n}@example.com' });
    instance = await startInstance({ env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate } });
    const { user, password } = imapkit.user(1);
    ownAddress = user;
    const server = (port: number) => ({ host: imapkit.host, port, secure: false, auth: { user, pass: password } });
    const created = await instance.api('POST', '/v1/account', {
        account: ACCOUNT,
        name: 'Token matrix',
        email: user,
        imap: server(imapkit.imapPort),
        smtp: server(imapkit.smtpPort)
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));

    // a stored message to reply to
    const subject = `Token matrix ${marker}`;
    const deadline = Date.now() + 90000;
    while (((await instance.api('GET', `/v1/account/${ACCOUNT}`)).body as { state: string }).state !== 'connected') {
        assert.ok(Date.now() < deadline, 'the account connects');
        await new Promise(resolve => setTimeout(resolve, 500));
    }
    assert.equal((await instance.api('POST', `/v1/account/${ACCOUNT}/submit`, { to: [{ address: user }], subject, text: 'reply to me' })).status, 200);
    while (!storedMessage) {
        assert.ok(Date.now() < deadline, 'the seed message arrived');
        const listing = (await instance.api('GET', `/v1/account/${ACCOUNT}/messages?path=INBOX`)).body as { messages?: { id: string; subject: string }[] };
        storedMessage = (listing.messages || []).find(message => message.subject === subject)?.id || '';
        if (!storedMessage) {
            await new Promise(resolve => setTimeout(resolve, 500));
        }
    }
});

after(async () => {
    await Promise.allSettled([instance?.stop(), imapkit?.stop()]);
});

test('every probe sits in the cell the published route map gives it', { skip }, async () => {
    const spec = (await (await fetch(`${instance.baseUrl}/swagger.json`)).json()) as { paths: Record<string, Record<string, Json>> };
    for (const probe of PROBES) {
        const operation = spec.paths[probe.path]?.[probe.method.toLowerCase()];
        assert.ok(operation, `${probe.method} ${probe.path} is in the document`);
        probe.action = operation['x-ee-action'];
        probe.group = operation['x-ee-group'];
        assert.ok(ACTIONS.includes(probe.action as string), `${probe.method} ${probe.path} has an action`);
        assert.ok(probe.group, `${probe.method} ${probe.path} has a group`);
    }
    grantable = [...new Set(PROBES.map(probe => probe.group as string))];
    // the probes reach every grantable section, so a section mutation always has somewhere to go
    assert.ok(grantable.length >= 15, `${grantable.length} sections probed`);
});

test('grants: the exact pair is allowed, one action or one section away is refused', { skip, timeout: 180000 }, async () => {
    for (const probe of PROBES) {
        const label = `${probe.method} ${probe.path}`;
        const exact = await mint({ permissions: { grants: [{ action: probe.action, group: probe.group }] } });
        assertAllowed(await probeAs(exact, probe), `${label} with its own grant`);

        for (const action of ACTIONS.filter(entry => entry !== probe.action)) {
            const token = await mint({ permissions: { grants: [{ action, group: probe.group }] } });
            const res = await probeAs(token, probe);
            assertRefused(res, `${label} with ${action} on ${probe.group}`, 403, 'Unauthorized permission');
            assert.deepEqual(res.body.requiredPermission, { action: probe.action, group: probe.group }, `${label} names what it needed`);
        }

        const otherGroup = grantable.find(group => group !== probe.group);
        const token = await mint({ permissions: { grants: [{ action: probe.action, group: otherGroup }] } });
        assertRefused(await probeAs(token, probe), `${label} with ${probe.action} on ${otherGroup}`, 403, 'Unauthorized permission');
    }
});

test('axes: both have to match, and every other action or section is not enough', { skip, timeout: 180000 }, async () => {
    for (const probe of PROBES) {
        const label = `${probe.method} ${probe.path}`;
        assertAllowed(
            await probeAs(await mint({ permissions: { actions: [probe.action], groups: [probe.group] } }), probe),
            `${label} with its action and section`
        );
        const otherActions = await mint({ permissions: { actions: ACTIONS.filter(a => a !== probe.action), groups: [probe.group] } });
        assertRefused(await probeAs(otherActions, probe), `${label} with every other action`, 403, 'Unauthorized permission');
        const otherGroups = await mint({ permissions: { actions: [probe.action], groups: grantable.filter(g => g !== probe.group) } });
        assertRefused(await probeAs(otherGroups, probe), `${label} with every other section`, 403, 'Unauthorized permission');
    }
});

test('an axis left out reaches the mail sections, never the instance ones', { skip }, async () => {
    const readAnything = await mint({ permissions: { actions: ['read'] } });
    assertAllowed(await get(readAnything, `/v1/account/${ACCOUNT}`), 'account read');
    assertAllowed(await get(readAnything, `/v1/account/${ACCOUNT}/messages?path=INBOX&pageSize=1`), 'message read');
    for (const path of ['/v1/settings', '/v1/oauth2', '/v1/license', '/v1/tokens']) {
        assertRefused(await get(readAnything, path), `${path} needs its section named`, 403, 'Unauthorized permission');
    }
    assertRefused(await call(readAnything, 'POST', '/v1/templates/template', {}), 'a write with read only', 403, 'Unauthorized permission');
});

test('a narrowed token can never mint or read a live provider token, whatever it lists', { skip }, async () => {
    const everything = await mint({ permissions: { actions: ACTIONS, groups: grantable } });
    assertRefused(await call(everything, 'POST', '/v1/tokens', { description: 'x', account: ACCOUNT }), 'mint', 403, 'Unauthorized permission');
    assertRefused(await get(everything, `/v1/account/${ACCOUNT}/oauth-token`), 'oauth token', 403, 'Unauthorized permission');
});

test('scopes: api reaches the REST API, every other scope alone does not', { skip }, async () => {
    assertAllowed(await get(await mint({ account: ACCOUNT, scopes: ['api'] }), `/v1/account/${ACCOUNT}`), 'api scope');
    for (const scope of ['smtp', 'imap-proxy', 'mcp', 'mcp-manage']) {
        const res = await get(await mint({ account: ACCOUNT, scopes: [scope] }), `/v1/account/${ACCOUNT}`);
        assertRefused(res, `${scope} scope on REST`, 403, 'Unauthorized scope');
        assert.equal(res.body.requestedScope, 'api');
    }
});

test('account binding: its own account only, and nothing instance-wide', { skip }, async () => {
    const bound = await mint({ account: ACCOUNT });
    assertAllowed(await get(bound, `/v1/account/${ACCOUNT}`), 'own account');
    assertAllowed(await get(bound, `/v1/account/${ACCOUNT}/messages?path=INBOX&pageSize=1`), 'own messages');
    assertAllowed(await get(bound, `/v1/tokens?account=${ACCOUNT}`), 'own tokens');
    assertRefused(await get(bound, `/v1/account/${OTHER}`), 'another account', 403, 'Unauthorized account');
    assertRefused(await get(bound, `/v1/account/${ACCOUNT.toUpperCase()}`), 'the same name in another case', 403, 'Unauthorized account');
    assertRefused(await get(bound, '/v1/tokens'), 'every token', 403, 'Unauthorized account');
    assertRefused(await get(bound, `/v1/tokens?account=${OTHER}`), "another account's tokens", 403, 'Unauthorized account');
    assertRefused(await get(bound, '/v1/settings'), 'settings', 403, 'Unauthorized account');
    assertRefused(await get(bound, '/v1/accounts'), 'the account list', 403, 'Unauthorized account');

    // binding and narrowing apply together
    const boundReader = await mint({ account: ACCOUNT, permissions: { actions: ['read'], groups: ['message'] } });
    assertAllowed(await get(boundReader, `/v1/account/${ACCOUNT}/messages?path=INBOX&pageSize=1`), 'bound reader');
    assertRefused(await get(boundReader, `/v1/account/${OTHER}/messages?path=INBOX`), 'bound reader, other account', 403, 'Unauthorized account');
    assertRefused(await get(boundReader, `/v1/account/${ACCOUNT}/mailboxes`), 'bound reader, other section', 403, 'Unauthorized permission');
});

test('address allowlist: the address or a range holding it, nothing next to it', { skip }, async () => {
    for (const addresses of [['127.0.0.1'], ['127.0.0.0/8'], ['10.0.0.1', '127.0.0.1'], ['127.0.0.1/32']]) {
        assertAllowed(await get(await mint({ account: ACCOUNT, restrictions: { addresses } }), `/v1/account/${ACCOUNT}`), `addresses ${addresses}`);
    }
    for (const addresses of [['127.0.0.2'], ['127.0.0.0/32'], ['128.0.0.0/8'], ['10.0.0.0/8'], ['::2']]) {
        const res = await get(await mint({ account: ACCOUNT, restrictions: { addresses } }), `/v1/account/${ACCOUNT}`);
        assertRefused(res, `addresses ${addresses}`, 403, 'Unauthorized address');
        assert.ok(res.body.remoteAddress, 'the refusal names the address');
    }
});

test('referrer allowlist: the pattern, not a look-alike', { skip }, async () => {
    const token = await mint({ account: ACCOUNT, restrictions: { referrers: ['https://app.example.com/*'] } });
    const probe = (referer?: string) => get(token, `/v1/account/${ACCOUNT}`, referer === undefined ? {} : { Referer: referer });
    assertAllowed(await probe('https://app.example.com/inbox'), 'matching referrer');
    assertAllowed(await probe('https://app.example.com/'), 'the root of it');
    for (const referer of [
        undefined,
        'http://app.example.com/inbox',
        'https://app.example.com.evil.test/inbox',
        'https://evil.test/https://app.example.com/',
        'https://other.example.com/inbox'
    ]) {
        assertRefused(await probe(referer), `referrer ${referer}`, 403, 'Unauthorized referrer');
    }
});

test('rate limit: the limit and not one more, and a refused request spends nothing', { skip }, async () => {
    const token = await mint({
        account: ACCOUNT,
        permissions: { actions: ['read'], groups: ['account'] },
        restrictions: { rateLimit: { maxRequests: 3, timeWindow: 600 } }
    });
    // refused by the permissions first: these must not count
    for (let i = 0; i < 4; i++) {
        assertRefused(await get(token, `/v1/account/${ACCOUNT}/mailboxes`), 'refused by section', 403, 'Unauthorized permission');
    }
    for (let i = 1; i <= 3; i++) {
        const res = await get(token, `/v1/account/${ACCOUNT}`);
        assertAllowed(res, `request ${i} of 3`);
        assert.equal(Number(res.headers.get('x-ratelimit-remaining')), 3 - i);
    }
    const over = await get(token, `/v1/account/${ACCOUNT}`);
    assertRefused(over, 'request 4 of 3', 429, 'Rate limit exceeded');
    assert.ok(Number(over.headers.get('retry-after')) > 0, 'says when to try again');

    // the limit is per token: a sibling with the same limit is untouched
    assertAllowed(
        await get(await mint({ account: ACCOUNT, restrictions: { rateLimit: { maxRequests: 3, timeWindow: 600 } } }), `/v1/account/${ACCOUNT}`),
        'a sibling'
    );
});

test('expiry: works until the moment, refused after it', { skip, timeout: 30000 }, async () => {
    const expires = new Date(Date.now() + 3000).toISOString();
    const token = await mint({ account: ACCOUNT, expires });
    assertAllowed(await get(token, `/v1/account/${ACCOUNT}`), 'before expiry');
    await new Promise(resolve => setTimeout(resolve, Math.max(0, new Date(expires).getTime() - Date.now()) + 1500));
    assertRefused(await get(token, `/v1/account/${ACCOUNT}`), 'after expiry', 401);
});

test('revocation: a deleted token is refused at once, by value or by id', { skip }, async () => {
    const byValue = await mint({ account: ACCOUNT });
    assertAllowed(await get(byValue, `/v1/account/${ACCOUNT}`), 'before revocation');
    assert.equal((await instance.api('DELETE', `/v1/tokens/${byValue}`)).status, 200);
    assertRefused(await get(byValue, `/v1/account/${ACCOUNT}`), 'after revocation', 401);

    const res = await call(instance.token, 'POST', '/v1/tokens', { description: `token matrix ${marker}`, scopes: ['api'], account: ACCOUNT });
    assert.equal((await instance.api('DELETE', `/v1/tokens/${res.body.id}`)).status, 200);
    assertRefused(await get(res.body.token, `/v1/account/${ACCOUNT}`), 'after revocation by id', 401);
});

test('send limit: counted per message, a refused submission spends nothing', { skip, timeout: 60000 }, async () => {
    const token = await mint({ account: ACCOUNT, restrictions: { sendRateLimit: { maxMessages: 2, timeWindow: 3600 } } });
    const message = (n: number) => ({ to: [{ address: ownAddress }], subject: `Token matrix send ${n} ${marker}`, text: 'send limit' });

    // validation refuses these before the guard counts anything
    for (let i = 0; i < 3; i++) {
        assert.equal((await submit(token, { to: 'not a list' })).status, 400);
    }
    // a mail merge of three would send three: refused whole, nothing spent
    const merge = await submit(token, {
        subject: `Token matrix merge ${marker}`,
        text: 'merge',
        mailMerge: [1, 2, 3].map(n => ({ to: { address: ownAddress }, params: { n } }))
    });
    assertRefused(merge, 'a merge over the limit', 429);
    assert.equal(merge.body.code, 'SendRateLimited');

    assertQueued(await submit(token, message(1)), 'message 1 of 2');
    assertQueued(await submit(token, message(2)), 'message 2 of 2');
    const over = await submit(token, message(3));
    assertRefused(over, 'message 3 of 2', 429);
    assert.equal(over.body.code, 'SendRateLimited');
    assert.ok(Number(over.headers.get('retry-after')) > 0);

    // reading is not sending
    assertAllowed(await get(token, `/v1/account/${ACCOUNT}`), 'a read past the send limit');
});

test('reply-only: a reply to a stored message, and nothing it could be stretched into', { skip, timeout: 60000 }, async () => {
    const token = await mint({ account: ACCOUNT, restrictions: { replyOnly: true } });
    const reply = (extra: Json = {}) => ({ reference: { message: storedMessage, action: 'reply' }, text: `reply ${marker}`, ...extra });

    assertQueued(await submit(token, reply()), 'a reply');
    assertQueued(await submit(token, reply({ reference: { message: storedMessage, action: 'reply-all' } })), 'a reply to all');

    const mutations: Record<string, Json> = {
        'a forward': reply({ reference: { message: storedMessage, action: 'forward' } }),
        'a new message': { to: [{ address: ownAddress }], subject: 'new', text: 'new' },
        'a reply with its own recipient': reply({ to: [{ address: 'someone@example.com' }] }),
        'a reply with a copy': reply({ bcc: [{ address: 'someone@example.com' }] }),
        'a reply with a header': reply({ headers: { 'X-Test': '1' } }),
        'a reply with an attachment': reply({ attachments: [{ filename: 'a.txt', content: 'YQ==', encoding: 'base64' }] }),
        'a reply with its own envelope': reply({ envelope: { from: ownAddress, to: ['someone@example.com'] } })
    };
    for (const [label, payload] of Object.entries(mutations)) {
        const res = await submit(token, payload);
        assertRefused(res, label, 403);
        assert.equal(res.body.code, 'ReplyOnly', `${label}: ${describe(res)}`);
    }
});

test('mint refusals: what can not be issued at all', { skip }, async () => {
    await mintRefused({ scopes: ['api'] }, 400); // instance-wide and not narrowed
    await mintRefused({ permissions: null }, 400);
    await mintRefused({ permissions: {} }, 400);
    await mintRefused({ permissions: { actions: [] } }, 400);
    await mintRefused({ permissions: { groups: ['admin'] } }, 400);
    await mintRefused({ permissions: { grants: [{ action: 'read', group: 'admin' }] } }, 400);
    await mintRefused({ permissions: { grants: [{ action: 'read', group: 'message' }], actions: ['read'] } }, 400);
    await mintRefused({ permissions: { actions: ['delete'] } }, 400);
    await mintRefused({ account: ACCOUNT, expires: new Date(Date.now() - 60000).toISOString() }, 400);
    await mintRefused({ account: ACCOUNT, scopes: ['api', 'smtp'], restrictions: { replyOnly: true } }, 400);
    await mintRefused({ account: ACCOUNT, restrictions: { addresses: ['not an address'] } }, 400);
    await mintRefused({ account: MISSING }, 404);

    // only a full root token mints: a bound one and a narrowed one are both refused
    await mintRefused({ account: ACCOUNT }, 403, await mint({ account: ACCOUNT }));
});

test('a limited root token can not mint a successor without its limits', { skip, timeout: 120000 }, async () => {
    const widens = async (creator: string, payload: Json, label: string) => {
        const res = await mintRefused(payload, 403, creator);
        assert.equal(res.body.code, 'MintWidensRestrictions', `${label}: ${describe(res)}`);
    };

    const byAddress = await provisionRootToken(instance, { scopes: ['*'], restrictions: { addresses: ['127.0.0.0/8'] } });
    await mint({ account: ACCOUNT, restrictions: { addresses: ['127.0.0.1'] } }, byAddress);
    await mint({ account: ACCOUNT, restrictions: { addresses: ['127.0.0.0/8'] } }, byAddress);
    await widens(byAddress, { account: ACCOUNT }, 'no addresses');
    await widens(byAddress, { account: ACCOUNT, restrictions: { addresses: ['127.0.0.0/7'] } }, 'a wider range');
    await widens(byAddress, { account: ACCOUNT, restrictions: { addresses: ['127.0.0.1', '10.0.0.1'] } }, 'one address outside');

    const byReferrer = await provisionRootToken(instance, {
        scopes: ['*'],
        restrictions: { addresses: ['127.0.0.1'], referrers: ['https://app.example.com/*'] }
    });
    const viaApp = (restrictions: Json) =>
        call(
            byReferrer,
            'POST',
            '/v1/tokens',
            { description: `token matrix ${marker}`, scopes: ['api'], account: ACCOUNT, restrictions },
            { Referer: 'https://app.example.com/admin' }
        );
    const same = await viaApp({ addresses: ['127.0.0.1'], referrers: ['https://app.example.com/*'] });
    assert.equal(same.status, 200, describe(same));
    const wider = await viaApp({ addresses: ['127.0.0.1'], referrers: ['https://*.example.com/*'] });
    assert.equal(wider.status, 403, describe(wider));
    assert.equal(wider.body.code, 'MintWidensRestrictions');

    const byRate = await provisionRootToken(instance, { scopes: ['*'], restrictions: { rateLimit: { maxRequests: 100, timeWindow: 60 } } });
    await mint({ account: ACCOUNT, restrictions: { rateLimit: { maxRequests: 100, timeWindow: 60 } } }, byRate);
    await mint({ account: ACCOUNT, restrictions: { rateLimit: { maxRequests: 10, timeWindow: 60 } } }, byRate);
    await widens(byRate, { account: ACCOUNT }, 'no rate limit');
    await widens(byRate, { account: ACCOUNT, restrictions: { rateLimit: { maxRequests: 101, timeWindow: 60 } } }, 'a larger burst');
    await widens(byRate, { account: ACCOUNT, restrictions: { rateLimit: { maxRequests: 100, timeWindow: 30 } } }, 'a faster rate');

    const bySend = await provisionRootToken(instance, { scopes: ['*'], restrictions: { sendRateLimit: { maxMessages: 5, timeWindow: 3600 } } });
    await mint({ account: ACCOUNT, restrictions: { sendRateLimit: { maxMessages: 5, timeWindow: 3600 } } }, bySend);
    await widens(bySend, { account: ACCOUNT }, 'no send limit');
    await widens(bySend, { account: ACCOUNT, restrictions: { sendRateLimit: { maxMessages: 6, timeWindow: 3600 } } }, 'more messages');
    await widens(bySend, { account: ACCOUNT, restrictions: { sendRateLimit: { maxMessages: 1, timeWindow: 60 } } }, 'a faster sustained rate');

    const byReply = await provisionRootToken(instance, { scopes: ['api'], restrictions: { replyOnly: true } });
    await mint({ account: ACCOUNT, scopes: ['api'], restrictions: { replyOnly: true } }, byReply);
    await widens(byReply, { account: ACCOUNT, scopes: ['api'] }, 'not reply-only');

    const byScope = await provisionRootToken(instance, { scopes: ['api'] });
    await mint({ account: ACCOUNT, scopes: ['api'] }, byScope);
    await widens(byScope, { account: ACCOUNT, scopes: ['api', 'smtp'] }, 'another scope');

    const expiry = Date.now() + 3600 * 1000;
    const byExpiry = await provisionRootToken(instance, { scopes: ['*'], expires: new Date(expiry) });
    await mint({ account: ACCOUNT, expires: new Date(expiry - 60000).toISOString() }, byExpiry);
    await widens(byExpiry, { account: ACCOUNT }, 'no expiry');
    await widens(byExpiry, { account: ACCOUNT, expires: new Date(expiry + 60000).toISOString() }, 'a later expiry');
});

test('nothing left the machine', { skip }, () => {
    assert.deepEqual(instance.egress.refused, []);
});
