// The MCP endpoint, ported from EmailEngine's mcp integration test (all but the OAuth authorization subtests, which
// minted an authorization code through EmailEngine internals and come separately). The restricted tokens are minted
// through POST /v1/tokens instead of the internal token module:
//
// - 404 while mcpEnabled is off, on once the setting is set; a token is required; GET and DELETE answer 405
// - the legacy era (initialize, notifications, tools/list, tools/call) and the modern era (server/discover, the
//   version and method headers checked against the body), documentation resources, search_docs and prompts
// - tool errors are results, an unknown tool a protocol error
// - an mcp-scoped token works here and not on REST, and sees only the tools its permissions allow; an account-bound
//   one sees only per-account tools; a referrer restriction applies to the outer request; a rate limit counts tool calls
//
// Runs without a license.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { startInstance, type Instance } from '../src/instance.ts';

const MODERN = '2026-07-28';
const META_VERSION = 'io.modelcontextprotocol/protocolVersion';

// JSON-RPC answers, read field by field by the assertions
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

let instance: Instance;

before(async () => {
    instance = await startInstance();
});

after(async () => {
    await instance?.stop();
});

let rpcId = 0;

async function post(headers: Record<string, string>, payload: unknown): Promise<{ status: number; body: Json; headers: Headers }> {
    const res = await fetch(`${instance.baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
        body: JSON.stringify(payload)
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : {}, headers: res.headers };
}

const legacy = (method: string, params: Json = {}, token = instance.token) =>
    post({ Authorization: `Bearer ${token}`, 'MCP-Protocol-Version': '2025-06-18' }, { jsonrpc: '2.0', id: ++rpcId, method, params });

function modern(
    method: string,
    params: Json = {},
    options: { token?: string; headerVersion?: string; metaVersion?: string; headerName?: string; referer?: string } = {}
) {
    const body = { ...params, _meta: { [META_VERSION]: options.metaVersion || MODERN } };
    return post(
        {
            Authorization: `Bearer ${options.token || instance.token}`,
            'MCP-Protocol-Version': options.headerVersion || MODERN,
            'Mcp-Method': method,
            ...(params.name ? { 'Mcp-Name': options.headerName || params.name } : {}),
            ...(options.referer ? { Referer: options.referer } : {})
        },
        { jsonrpc: '2.0', id: ++rpcId, method, params: body }
    );
}

const toolNames = (answer: { body: Json }): string[] => answer.body.result.tools.map((tool: { name: string }) => tool.name);

function assertListAccountsOk(answer: { status: number; body: Json }) {
    assert.equal(answer.status, 200, JSON.stringify(answer.body).slice(0, 512));
    assert.ok(!answer.body.result.isError, JSON.stringify(answer.body.result).slice(0, 512));
    assert.ok(Array.isArray(answer.body.result.structuredContent.accounts));
}

async function mint(body: Json): Promise<string> {
    const res = await instance.api('POST', '/v1/tokens', body);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return (res.body as { token: string }).token;
}

test('the endpoint is off until mcpEnabled is set, needs a token, and takes only POST', async () => {
    const off = await legacy('ping');
    assert.equal(off.status, 404);
    assert.match(off.body.message, /Configuration > MCP/);
    assert.equal((await instance.api('POST', '/v1/settings', { mcpEnabled: true })).status, 200);
    const ping = await legacy('ping');
    assert.equal(ping.status, 200);
    assert.deepEqual(ping.body.result, {});
    assert.equal((await post({ 'MCP-Protocol-Version': '2025-06-18' }, { jsonrpc: '2.0', id: 1, method: 'ping', params: {} })).status, 401);
    for (const method of ['GET', 'DELETE']) {
        const res = await fetch(`${instance.baseUrl}/mcp`, { method });
        await res.arrayBuffer();
        assert.equal(res.status, 405);
        assert.equal(res.headers.get('allow'), 'POST');
    }
});

test('the legacy era: initialize, notifications, tools/list and tools/call', async () => {
    const init = await legacy('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'conformance', version: '1.0.0' } });
    assert.equal(init.status, 200);
    assert.equal(init.body.result.protocolVersion, '2025-06-18');
    assert.equal(init.body.result.serverInfo.name, 'EmailEngine');
    assert.equal(init.headers.get('mcp-session-id'), null, 'a stateless server mints no session');
    const initialized = await post(
        { Authorization: `Bearer ${instance.token}`, 'MCP-Protocol-Version': '2025-06-18' },
        { jsonrpc: '2.0', method: 'notifications/initialized' }
    );
    assert.equal(initialized.status, 202);
    const names = toolNames(await legacy('tools/list'));
    assert.ok(names.includes('list_accounts') && names.includes('send_message'));
    assert.equal(new Set(names).size, names.length, 'no tool listed twice');
    assertListAccountsOk(await legacy('tools/call', { name: 'list_accounts', arguments: {} }));
});

test('documentation resources, search_docs and prompts', async () => {
    const init = await legacy('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'conformance', version: '1' } });
    assert.ok(init.body.result.capabilities.prompts);
    assert.match(init.body.result.instructions, /emailengine:\/\/docs\/getting-started/);
    assert.ok((await legacy('resources/list')).body.result.resources.some((entry: { uri: string }) => entry.uri === 'emailengine://docs/sending'));
    assert.match((await legacy('resources/read', { uri: 'emailengine://docs/sending' })).body.result.contents[0].text, /^# /);
    const search = await legacy('tools/call', { name: 'search_docs', arguments: { query: 'verify webhook signature' } });
    assert.ok(!search.body.result.isError);
    assert.match(search.body.result.content[0].text, /emailengine:\/\/docs\/webhooks/);
    assert.ok((await legacy('prompts/list')).body.result.prompts.some((prompt: { name: string }) => prompt.name === 'triage-inbox'));
    assert.match((await legacy('prompts/get', { name: 'triage-inbox', arguments: { folder: 'INBOX' } })).body.result.messages[0].content.text, /INBOX/);
});

test('the modern era: discover, tools/call, and the headers checked against the body', async () => {
    const discover = await modern('server/discover');
    assert.equal(discover.status, 200);
    assert.equal(discover.body.result.resultType, 'complete');
    assert.ok(discover.body.result.supportedVersions.includes(MODERN));
    const call = await modern('tools/call', { name: 'list_accounts', arguments: {} });
    assert.equal(call.body.result.resultType, 'complete');
    assert.ok(Array.isArray(call.body.result.structuredContent.accounts));

    const mismatch = await modern('ping', {}, { headerVersion: '2025-11-25' });
    assert.deepEqual([mismatch.status, mismatch.body.error.code], [400, -32020]);
    const unsupported = await modern('ping', {}, { headerVersion: '2030-01-01', metaVersion: '2030-01-01' });
    assert.deepEqual([unsupported.status, unsupported.body.error.code], [400, -32022]);
    assert.ok(unsupported.body.error.data.supported.includes(MODERN));
    const badName = await modern('tools/call', { name: 'list_accounts', arguments: {} }, { headerName: 'other_tool' });
    assert.deepEqual([badName.status, badName.body.error.code], [400, -32020]);
    const unknown = await modern('completion/complete');
    assert.deepEqual([unknown.status, unknown.body.error.code], [404, -32601]);
});

test('tool errors are results, an unknown tool a protocol error', async () => {
    const unknownTool = await legacy('tools/call', { name: 'no_such_tool', arguments: {} });
    assert.equal(unknownTool.status, 200);
    assert.equal(unknownTool.body.error.code, -32602);
    assert.match(unknownTool.body.error.message, /tools\/list/);
    const badArgs = await legacy('tools/call', { name: 'list_accounts', arguments: { bogus: true } });
    assert.equal(badArgs.body.result.isError, true);
    assert.match(badArgs.body.result.content[0].text, /bogus/);
});

test('an mcp-scoped token works here and not on REST, and sees only what its permissions allow', async () => {
    const token = await mint({ description: 'mcp scoped', scopes: ['mcp'], permissions: { actions: ['read'], groups: ['account'] } });
    assertListAccountsOk(await modern('tools/call', { name: 'list_accounts', arguments: {} }, { token }));
    const rest = await fetch(`${instance.baseUrl}/v1/accounts`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(rest.status, 403);
    assert.match(((await rest.json()) as { message: string }).message, /scope/i);
    const outbox = await modern('tools/call', { name: 'get_outbox', arguments: {} }, { token });
    assert.equal(outbox.body.result.isError, true);
    assert.match(outbox.body.result.content[0].text, /permission/i);
    assert.deepEqual(toolNames(await modern('tools/list', {}, { token })), ['get_account', 'get_server_signatures', 'list_accounts', 'search_docs']);
});

test('an account-bound token sees only the per-account tools', async () => {
    const account = 'mcp-bound';
    const unreachable = { host: '127.0.0.1', port: 1, secure: false, auth: { user: 'mcp-bound@example.com', pass: 'secret' } };
    assert.equal(
        (await instance.api('POST', '/v1/account', { account, name: 'MCP bound', email: 'mcp-bound@example.com', imap: unreachable, smtp: unreachable }))
            .status,
        200
    );
    const token = await mint({ description: 'mcp bound', scopes: ['mcp'], account });
    const names = toolNames(await modern('tools/list', {}, { token }));
    assert.ok(!names.includes('list_accounts') && !names.includes('get_outbox'), 'instance tools are hidden');
    assert.ok(names.includes('get_message') && names.includes('list_mailboxes'));
});

test('a referrer restriction applies to the outer request, and a rate limit counts tool calls', async () => {
    const permissions = { actions: ['read'], groups: ['account'] };
    const restricted = await mint({
        description: 'mcp referrer',
        scopes: ['api'],
        permissions,
        restrictions: { referrers: ['https://allowed.example.com/*'] }
    });
    const bare = await modern('tools/call', { name: 'list_accounts', arguments: {} }, { token: restricted });
    assert.equal(bare.status, 403);
    assert.match(bare.body.message, /referrer/i);
    assertListAccountsOk(
        await modern('tools/call', { name: 'list_accounts', arguments: {} }, { token: restricted, referer: 'https://allowed.example.com/dashboard' })
    );

    const limited = await mint({
        description: 'mcp rate limit',
        scopes: ['api'],
        permissions,
        restrictions: { rateLimit: { maxRequests: 4, timeWindow: 3600 } }
    });
    for (let i = 0; i < 4; i++) {
        assertListAccountsOk(await modern('tools/call', { name: 'list_accounts', arguments: {} }, { token: limited }));
    }
    assert.equal((await modern('tools/call', { name: 'list_accounts', arguments: {} }, { token: limited })).status, 429, 'the call past the budget is refused');
});
