// What a credential can find out about webhooks, AI processing and the instance without a protected setting, and the one
// way a restricted credential moves the global webhook target:
//
// - PUT /v1/webhooks/target takes only https hosts webhookRouteTargetHosts lists, never while global custom headers are
//   set, and needs the webhook-target permission group, which over MCP only Administer has
// - the failure of a test delivery, which can quote the target's host, is told in full to an unrestricted token only
// - the stored filter of a route and the AI processing filter answer whether they select an event, without delivering
//   it, and refuse to run a script
// - the queued deliveries are listed per state, and the instance health names no target
//
// Runs without a license.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { freePort, startInstance, type Instance } from '../src/instance.ts';
import { mcpCall } from '../src/fixtures/mcp.ts';

// JSON answers, read field by field by the assertions
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

let instance: Instance;

before(async () => {
    instance = await startInstance();
    await saveSettings({ webhooksEnabled: true, webhookRouteTargetHosts: ['hooks.example.com'], mcpEnabled: true });
});

after(async () => {
    await instance?.stop();
});

async function saveSettings(values: Record<string, unknown>) {
    const res = await instance.api('POST', '/v1/settings', values);
    assert.equal(res.status, 200, JSON.stringify(res.body));
}

async function as(token: string, method: string, path: string, body?: unknown) {
    const res = await fetch(instance.baseUrl + path, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
    return { status: res.status, body: (await res.json()) as Json };
}

async function narrowed(grants: { action: string; group: string }[]): Promise<string> {
    const res = await instance.api('POST', '/v1/tokens', { description: 'narrowed', scopes: ['api'], permissions: { grants } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return (res.body as { token: string }).token;
}

async function storedTarget() {
    return ((await instance.api('GET', '/v1/settings?webhooks=true')).body as Json).webhooks;
}

const setTarget = (token: string, targetUrl: string) => as(token, 'PUT', '/v1/webhooks/target', { targetUrl });

test('a restricted token moves the global webhook target to an allowed host only', async () => {
    await saveSettings({ webhooks: 'https://operator.example.com/in' });
    const without = await setTarget(await narrowed([{ action: 'write', group: 'webhook' }]), 'https://hooks.example.com/in');
    assert.equal(without.status, 403);
    assert.deepEqual(without.body.requiredPermission, { action: 'write', group: 'webhook-target' });

    const token = await narrowed([{ action: 'write', group: 'webhook-target' }]);
    for (const url of ['https://other.example.com/in', 'http://hooks.example.com/in', 'https://hooks.example.com:8443/in']) {
        const refused = await setTarget(token, url);
        assert.equal(refused.status, 403, url);
        assert.equal(refused.body.code, 'TargetHostNotAllowed', url);
    }

    await saveSettings({ webhooksCustomHeaders: [{ key: 'Authorization', value: 'Bearer operator' }] });
    const headers = await setTarget(token, 'https://hooks.example.com/in');
    assert.equal(headers.status, 403);
    assert.equal(headers.body.code, 'CustomHeadersSet');
    assert.equal(await storedTarget(), 'https://operator.example.com/in');
    await saveSettings({ webhooksCustomHeaders: [] });

    assert.deepEqual((await setTarget(token, 'https://hooks.example.com/in')).body, { updated: true, webhooksEnabled: true });
    assert.equal(await storedTarget(), 'https://hooks.example.com/in');
    assert.deepEqual((await setTarget(token, 'https://hooks.example.com/in')).body, { updated: false, webhooksEnabled: true });
});

test('over MCP only Administer sets the target, and Observe has the reading tools', async () => {
    const names = async (level: string) => {
        const result = await instance.cli(['tokens', 'issue', '--scope', `mcp-manage:${level}`, '--description', `MCP ${level}`]);
        const listed = await mcpCall(instance, result.stdout.trim(), 'tools/list', {});
        assert.equal(listed.status, 200, JSON.stringify(listed.body));
        return (listed.body as Json).result.tools.map((tool: { name: string }) => tool.name) as string[];
    };
    const [observe, operate, administer] = [await names('observe'), await names('operate'), await names('administer')];
    for (const name of ['list_queued_webhooks', 'check_webhook_route', 'check_ai_filter', 'get_instance_health']) {
        assert.ok(observe.includes(name), `Observe lists ${name}`);
    }
    assert.ok(!observe.includes('test_webhook_target') && operate.includes('test_webhook_target'), 'a test delivery needs Operate');
    assert.ok(!operate.includes('set_webhook_target') && administer.includes('set_webhook_target'), 'the target needs Administer');
});

test('a failed test delivery gives its message to an unrestricted token only', async () => {
    // a port nothing listens on
    await saveSettings({ webhooks: `http://127.0.0.1:${await freePort()}/in` });
    const token = await narrowed([{ action: 'write', group: 'webhook' }]);
    const restricted = await as(token, 'POST', '/v1/webhooks/test', {});
    assert.equal(restricted.status, 200, JSON.stringify(restricted.body));
    assert.equal(restricted.body.success, false);
    assert.ok(!JSON.stringify(restricted.body).includes('127.0.0.1'), JSON.stringify(restricted.body));
    const full = (await instance.api('POST', '/v1/webhooks/test', {})).body as Json;
    assert.equal(full.success, false);
    // the no-egress proxy words the failure, so what is checked is that the restricted token got another text
    assert.ok(full.error);
    assert.notEqual(restricted.body.error, full.error);
});

test('the stored filter of a route is checked without delivering, and a script is never run', async () => {
    const create = async (values: Record<string, unknown>) => {
        const res = await instance.api('POST', '/v1/webhookRoutes', { name: 'Checked', targetUrl: 'https://hooks.example.com/r', enabled: false, ...values });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        return `/v1/webhookRoutes/webhookRoute/${(res.body as { id: string }).id}/check`;
    };
    const filtered = await create({ filter: { events: ['messageNew'] } });
    const token = await narrowed([{ action: 'read', group: 'webhook' }]);
    const matching = await as(token, 'POST', filtered, { event: 'messageNew' });
    assert.equal(matching.status, 200, JSON.stringify(matching.body));
    assert.equal(matching.body.matches, true);
    assert.equal(matching.body.body.event, 'messageNew');
    const other = await as(token, 'POST', filtered, { event: 'messageDeleted' });
    assert.equal(other.body.matches, false);
    assert.ok(other.body.reason, 'a refusal says why');

    assert.equal((await as(token, 'POST', await create({ content: { fn: 'return true;' } }), { event: 'messageNew' })).status, 400);
});

test('the AI processing filter answers which message it selects', async () => {
    await saveSettings({ openAiPreProcessingFilter: { conditions: [{ field: 'data.subject', op: 'contains', values: ['invoice'] }] } });
    const check = async (subject: string) => {
        const res = await instance.api('POST', '/v1/settings/aiFilter/check', {
            message: { account: 'a', path: 'INBOX', subject }
        });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        return res.body as Json;
    };
    const selected = await check('Your invoice');
    assert.deepEqual([selected.matches, selected.hasFilter, selected.processingEnabled], [true, true, false], selected.reason);
    const skipped = await check('Lunch');
    assert.equal(skipped.matches, false);
    assert.ok(skipped.reason);
});

test('queued deliveries are listed by state, for the instance and for one account', async () => {
    const token = await narrowed([{ action: 'read', group: 'webhook-deliveries' }]);
    for (const path of ['/v1/webhooks/queued', '/v1/webhooks/queued?state=delayed', '/v1/account/nobody/webhooks/queued']) {
        const res = await as(token, 'GET', path);
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.deepEqual(res.body.deliveries, [], path);
        assert.equal(res.body.total, 0, path);
    }
    assert.equal((await as(token, 'GET', '/v1/webhooks/queued?state=failed')).status, 400);
});

test('the instance health tells what needs attention and names no target', async () => {
    await saveSettings({ webhooks: 'https://private-receiver.example.com/in' });
    const res = await as(await narrowed([{ action: 'read', group: 'diagnostics' }]), 'GET', '/v1/instance/health');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(['ok', 'warning', 'error'].includes(res.body.status));
    assert.equal(res.body.webhooks.targetSet, true);
    assert.deepEqual(
        res.body.queues.map((entry: { queue: string }) => entry.queue),
        ['notify', 'submit']
    );
    assert.ok(!JSON.stringify(res.body).includes('private-receiver'), 'the target is a protected setting');
});
