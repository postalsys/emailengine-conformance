// Webhook routes written by restricted credentials, ported from EmailEngine's webhook-routes integration test, which
// provisioned its tokens through EmailEngine's internal modules. Here the narrowed tokens come from POST /v1/tokens and
// the MCP tokens from the build's CLI (`--scope mcp-manage:<level>`):
//
// - over REST a narrowed token needs the webhook-routes group, writes only the code-free filter (never scripts), and
//   only to the hosts webhookRouteTargetHosts lists; a stored header is masked on read and cleared when a restricted
//   token moves the route; createdBy names the token by its id
// - an unrestricted token still writes scripts, and a restricted one can not change such a route
// - over MCP the Administer level lists and calls create_webhook_route (without the scripts in its schema), Operate
//   does not see it
//
// Runs without a license.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { startInstance, type Instance } from '../src/instance.ts';

// JSON answers, read field by field by the assertions
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

let instance: Instance;

before(async () => {
    instance = await startInstance();
    const saved = await instance.api('POST', '/v1/settings', { webhookRouteTargetHosts: ['hooks.example.com'], mcpEnabled: true });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
});

after(async () => {
    await instance?.stop();
});

const tokenId = (token: string) => crypto.createHash('sha256').update(Buffer.from(token, 'hex')).digest('hex');

async function as(token: string, method: string, path: string, body?: unknown) {
    const res = await fetch(instance.baseUrl + path, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
    return { status: res.status, body: (await res.json()) as Json };
}

async function narrowed(permissions: Record<string, unknown>, description: string): Promise<string> {
    const res = await instance.api('POST', '/v1/tokens', { description, scopes: ['api'], permissions });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return (res.body as { token: string }).token;
}

async function mcpToken(level: string): Promise<string> {
    const result = await instance.cli(['tokens', 'issue', '--scope', `mcp-manage:${level}`, '--description', `MCP ${level}`]);
    const token = result.stdout.trim();
    assert.match(token, /^[0-9a-f]{64}$/, result.stderr || result.stdout);
    return token;
}

let rpcId = 0;
async function mcp(token: string, method: string, params: Record<string, unknown> = {}) {
    const res = await fetch(`${instance.baseUrl}/mcp`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'MCP-Protocol-Version': '2025-06-18'
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params })
    });
    return { status: res.status, body: (await res.json()) as Json };
}

const route = (id: string) => instance.api('GET', `/v1/webhookRoutes/webhookRoute/${id}`) as Promise<{ status: number; body: Json }>;

test('a narrowed token needs the webhook-routes group', async () => {
    const token = await narrowed({ actions: ['read', 'write'], groups: ['webhook'] }, 'routes without the group');
    const res = await as(token, 'POST', '/v1/webhookRoutes', { name: 'x', targetUrl: 'https://hooks.example.com/x', filter: { events: ['messageNew'] } });
    assert.equal(res.status, 403);
    assert.deepEqual(res.body.requiredPermission, { action: 'write', group: 'webhook-routes' });
});

test('with the group it writes the filter, to listed hosts only, and a move clears the stored headers', async () => {
    const token = await narrowed({ actions: ['read', 'write', 'destructive'], groups: ['webhook', 'webhook-routes'] }, 'route agent');
    const scripted = await as(token, 'POST', '/v1/webhookRoutes', { name: 'x', targetUrl: 'https://hooks.example.com/x', content: { fn: 'return true;' } });
    assert.equal(scripted.status, 403);
    assert.equal(scripted.body.code, 'ScriptsNotAllowed');
    const elsewhere = await as(token, 'POST', '/v1/webhookRoutes', { name: 'x', targetUrl: 'https://other.example.com/x', filter: { events: ['messageNew'] } });
    assert.equal(elsewhere.status, 403);
    assert.equal(elsewhere.body.code, 'TargetHostNotAllowed');

    const ok = await as(token, 'POST', '/v1/webhookRoutes', {
        name: 'Agent route',
        targetUrl: 'https://hooks.example.com/in',
        customHeaders: [{ key: 'Authorization', value: 'Bearer integration' }],
        filter: { events: ['messageNew'], paths: ['INBOX'] }
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const read = (await route(ok.body.id)).body;
    assert.deepEqual(read.filter, { events: ['messageNew'], paths: ['INBOX'] });
    assert.equal(read.createdBy, tokenId(token));
    assert.equal(read.customHeaders[0].value, '******');

    assert.equal((await instance.api('POST', '/v1/settings', { webhookRouteTargetHosts: ['hooks.example.com', 'other.example.com'] })).status, 200);
    const moved = await as(token, 'PUT', `/v1/webhookRoutes/webhookRoute/${ok.body.id}`, { targetUrl: 'https://other.example.com/in' });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.deepEqual((await route(ok.body.id)).body.customHeaders, [], 'a restricted retarget clears the stored headers');
});

test('an unrestricted token writes scripts, and a restricted one can not change that route', async () => {
    const res = await instance.api('POST', '/v1/webhookRoutes', {
        name: 'Scripted',
        targetUrl: 'http://127.0.0.1:1/x',
        enabled: false,
        content: { fn: 'return false;' }
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const token = await narrowed({ actions: ['read', 'write'], groups: ['webhook', 'webhook-routes'] }, 'route agent 2');
    const locked = await as(token, 'PUT', `/v1/webhookRoutes/webhookRoute/${(res.body as { id: string }).id}`, { enabled: true });
    assert.equal(locked.status, 403);
    assert.equal(locked.body.code, 'ScriptedRouteLocked');
});

test('over MCP, Administer creates a route with the filter and Operate does not see the tool', async () => {
    const administer = await mcpToken('administer');
    const operate = await mcpToken('operate');
    const listed = await mcp(administer, 'tools/list');
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    const tool = listed.body.result.tools.find((entry: { name: string }) => entry.name === 'create_webhook_route');
    assert.ok(tool, 'Administer lists create_webhook_route');
    assert.ok(!('content' in tool.inputSchema.properties), 'the scripts are not in the tool schema');
    assert.ok(!(await mcp(operate, 'tools/list')).body.result.tools.some((entry: { name: string }) => entry.name === 'create_webhook_route'));

    const call = await mcp(administer, 'tools/call', {
        name: 'create_webhook_route',
        arguments: { name: 'MCP route', targetUrl: 'https://hooks.example.com/mcp', filter: { events: ['messageBounce'] } }
    });
    assert.equal(call.status, 200);
    assert.ok(!call.body.result.isError, JSON.stringify(call.body.result).slice(0, 512));
    assert.equal((await route(call.body.result.structuredContent.id)).body.createdBy, tokenId(administer));

    const sneaky = await mcp(administer, 'tools/call', {
        name: 'create_webhook_route',
        arguments: { name: 'x', targetUrl: 'https://hooks.example.com/x', filter: { events: ['*'] }, content: { fn: 'return true;' } }
    });
    assert.ok(sneaky.body.error || sneaky.body.result.isError, 'scripts are refused over MCP too');
    const refused = await mcp(operate, 'tools/call', {
        name: 'create_webhook_route',
        arguments: { name: 'x', targetUrl: 'https://hooks.example.com/x', filter: { events: ['*'] } }
    });
    assert.ok(refused.body.error || refused.body.result.isError, 'Operate can not call it');
});
