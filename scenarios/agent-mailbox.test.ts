// The agent mailbox recipe (EmailEngine's lib/mcp/docs/agent-mailboxes.md) end to end, ported from its agent-mailbox
// integration test, which used two live Ethereal mailboxes and minted its MCP credential through EmailEngine's internal
// token module. ImapKit stands in for the mailboxes and the credential comes from the build's CLI. A code-free webhook
// route bound to one account, taking messageNew of the Inbox and projected to a few fields, delivers exactly one signed
// notice per new message of that account and nothing of the other account's mail.
//
// The receiver is plain http on loopback, which a restricted credential may never target (its targets must be https
// hosts on webhookRouteTargetHosts), so the delivering route is created with the root token. The same route created by
// an account-bound MCP credential is checked as far as the stored route (disabled, so nothing is posted to the example
// host). Needs running workers.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the workers';

const ACCOUNT_A = 'agent-mailbox-a';
const ACCOUNT_B = 'agent-mailbox-b';
const FIELDS = ['account', 'data.id', 'data.threadId', 'data.subject', 'data.from', 'data.date'];
const SERVICE_SECRET = crypto.randomBytes(16).toString('hex');
// How long to keep listening after the expected notice, for a duplicate or a stray delivery
const QUIET_PERIOD = 8000;

// delivered JSON and MCP answers, read field by field by the assertions
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

interface Delivery {
    path: string;
    headers: http.IncomingHttpHeaders;
    raw: Buffer;
    body: Json | null;
}

const marker = crypto.randomBytes(4).toString('hex');
const subjectA = `Agent mailbox A ${marker}`;
const subjectB = `Agent mailbox B ${marker}`;

let imapkit: ImapKit;
let instance: Instance;
let receiver: http.Server;
const deliveries: Delivery[] = [];
let targetUrl = '';

before(async () => {
    if (skip) {
        return;
    }
    // the agent runner: records every delivery with its raw body, so the signature is checked over the exact bytes
    receiver = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
            const raw = Buffer.concat(chunks);
            let body: Json | null = null;
            try {
                body = JSON.parse(raw.toString());
            } catch {
                // recorded as unparsed; the assertions fail on it
            }
            deliveries.push({ path: req.url || '', headers: req.headers, raw, body });
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('OK');
        });
    });
    await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve));
    targetUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/agent/${marker}`;

    imapkit = await startImapKit({ users: 2, userPattern: 'user{n}@example.com' });
    instance = await startInstance({
        settings: { webhooksEnabled: true, serviceSecret: SERVICE_SECRET, webhookRouteTargetHosts: ['hooks.example.com'], mcpEnabled: true },
        env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate }
    });
    for (const [account, n] of [
        [ACCOUNT_A, 1],
        [ACCOUNT_B, 2]
    ] as const) {
        const { user, password } = imapkit.user(n);
        const server = (port: number) => ({ host: imapkit.host, port, secure: false, auth: { user, pass: password } });
        const res = await instance.api('POST', '/v1/account', {
            account,
            name: `Agent ${account}`,
            email: user,
            imap: server(imapkit.imapPort),
            smtp: server(imapkit.smtpPort)
        });
        assert.equal(res.status, 200, JSON.stringify(res.body));
    }
    const deadline = Date.now() + 90000;
    for (const account of [ACCOUNT_A, ACCOUNT_B]) {
        while (((await instance.api('GET', `/v1/account/${account}`)).body as { state: string }).state !== 'connected') {
            assert.ok(Date.now() < deadline, `${account} connects`);
            await new Promise(resolve => setTimeout(resolve, 500));
        }
    }
});

after(async () => {
    await Promise.allSettled([instance?.stop(), imapkit?.stop(), receiver ? new Promise(resolve => receiver.close(resolve)) : null]);
});

let rpcId = 0;
async function mcp(token: string, method: string, params: Json = {}): Promise<{ status: number; body: Json }> {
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

test('an account-bound Administer credential creates the route for its own account', { skip }, async () => {
    const issued = await instance.cli([
        'tokens',
        'issue',
        '--scope',
        'mcp-manage:administer',
        '--scope',
        'mcp:drafts',
        '--account',
        ACCOUNT_A,
        '--description',
        'agent mailbox setup'
    ]);
    const token = issued.stdout.trim();
    assert.match(token, /^[0-9a-f]{64}$/, issued.stderr || issued.stdout);

    // the prompt that walks an agent through it is offered to this credential, without an account argument
    const prompts = await mcp(token, 'prompts/list');
    assert.equal(prompts.status, 200);
    const wake = prompts.body.result.prompts.find((prompt: { name: string }) => prompt.name === 'wake-on-new-mail');
    assert.ok(wake, 'wake-on-new-mail is offered');
    assert.deepEqual(
        wake.arguments.map((arg: { name: string }) => arg.name),
        ['url', 'folder']
    );

    const call = await mcp(token, 'tools/call', {
        name: 'create_webhook_route',
        arguments: {
            name: `Agent mailbox (bound) ${marker}`,
            enabled: false,
            targetUrl: 'https://hooks.example.com/agent',
            filter: { events: ['messageNew'], paths: ['\\Inbox'], fields: FIELDS }
        }
    });
    assert.equal(call.status, 200);
    assert.ok(!call.body.result.isError, JSON.stringify(call.body.result).slice(0, 512));
    const stored = (await instance.api('GET', `/v1/webhookRoutes/webhookRoute/${call.body.result.structuredContent.id}`)).body as Json;
    assert.equal(stored.account, ACCOUNT_A, 'bound to the credential account');
    assert.deepEqual(stored.filter, { events: ['messageNew'], paths: ['\\Inbox'], fields: FIELDS });
});

test('mail to each mailbox wakes only the route bound to the first one, once, signed and projected', { skip, timeout: 180000 }, async () => {
    const created = await instance.api('POST', '/v1/webhookRoutes', {
        name: `Agent mailbox ${marker}`,
        targetUrl,
        account: ACCOUNT_A,
        filter: { events: ['messageNew'], paths: ['\\Inbox'], fields: FIELDS }
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal((created.body as { created: boolean }).created, true);

    // ImapKit delivers what an account sends back into its own inbox
    for (const [account, subject, n] of [
        [ACCOUNT_A, subjectA, 1],
        [ACCOUNT_B, subjectB, 2]
    ] as const) {
        const res = await instance.api('POST', `/v1/account/${account}/submit`, {
            to: [{ address: imapkit.user(n).user }],
            subject,
            text: `Hello agent ${marker}`
        });
        assert.equal(res.status, 200, JSON.stringify(res.body));
    }

    const deadline = Date.now() + 120000;
    let notice: Delivery | undefined;
    while (!notice) {
        assert.ok(Date.now() < deadline, 'the route delivered messageNew for the first mailbox');
        notice = deliveries.find(entry => entry.body?.data?.subject === subjectA);
        if (!notice) {
            await new Promise(resolve => setTimeout(resolve, 500));
        }
    }
    // the second mailbox received its message too, so its events were produced and had their chance
    for (;;) {
        const listing = (await instance.api('GET', `/v1/account/${ACCOUNT_B}/messages?path=INBOX`)).body as { messages?: { subject: string }[] };
        if ((listing.messages || []).some(message => message.subject === subjectB)) {
            break;
        }
        assert.ok(Date.now() < deadline, 'the second mailbox received its message');
        await new Promise(resolve => setTimeout(resolve, 500));
    }
    await new Promise(resolve => setTimeout(resolve, QUIET_PERIOD));

    const ours = deliveries.filter(entry => entry.path === `/agent/${marker}`);
    assert.equal(ours.length, 1, `exactly one delivery, got ${JSON.stringify(ours.map(entry => entry.body))}`);
    assert.ok(!deliveries.some(entry => JSON.stringify(entry.body || {}).includes(subjectB)), "the second mailbox's mail is not delivered");

    const { body, headers, raw } = notice as Delivery & { body: Json };
    const expected = Buffer.from(crypto.createHmac('sha256', SERVICE_SECRET).update(raw).digest('base64url'));
    const actual = Buffer.from(String(headers['x-ee-wh-signature'] || ''));
    assert.ok(expected.length === actual.length && crypto.timingSafeEqual(expected, actual), 'the signature covers the projected body');
    assert.equal(body.event, 'messageNew');
    assert.equal(body.account, ACCOUNT_A);
    assert.deepEqual(Object.keys(body).sort(), ['account', 'data', 'event']);
    const allowed = new Set(['id', 'threadId', 'subject', 'from', 'date']);
    for (const key of Object.keys(body.data)) {
        assert.ok(allowed.has(key), `data.${key} is not a projected field`);
    }
    assert.ok(body.data.id && body.data.date && body.data.from?.address);
    assert.equal(body.data.subject, subjectA);

    // the agent then reads the message by that id
    const message = await instance.api('GET', `/v1/account/${ACCOUNT_A}/message/${body.data.id}`);
    assert.equal(message.status, 200, JSON.stringify(message.body));
    assert.equal((message.body as { subject: string }).subject, subjectA);
});

test('nothing left the machine', { skip }, () => {
    assert.deepEqual(instance.egress.refused, []);
});
