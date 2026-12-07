// The code-free webhook route filter end to end, ported from EmailEngine's webhook-route-conditions integration test,
// which sent real mail through a live Ethereal mailbox. ImapKit stands in for it, delivering every sent message back
// into the account's INBOX: one route per condition (and per mutation of it that must select nothing or something
// else), each delivering to its own path on a local receiver, so the set of messages every route received can be
// compared with the set it should have. Two routes run the equivalent filter scripts beside their code-free twins, and
// one delivers a template body, checked as received. Needs running workers.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { startRecordingServer, type RecordingServer } from '../src/fixtures/recording-server.ts';
import { waitForAccountState, waitUntil } from '../src/fixtures/poll.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the workers';

const ACCOUNT = 'route-conditions';
const QUIET_PERIOD = 10000;

interface MessageSpec {
    subject: string;
    extraTo?: string[];
    cc?: { address: string }[];
    headers?: Record<string, string>;
    attachments?: Record<string, string>[];
}

const marker = crypto.randomBytes(4).toString('hex');

// The three messages, told apart by a word in the subject. Each differs from the others in
// the fields the conditions test
const MESSAGES: Record<string, MessageSpec> = {
    urgent: {
        subject: `URGENT ${marker} server down`,
        extraTo: ['ops@example.com'],
        attachments: [{ filename: 'report.pdf', content: Buffer.from('%PDF-1.4 test').toString('base64'), contentType: 'application/pdf', encoding: 'base64' }]
    },
    digest: {
        subject: `Weekly digest ${marker}`,
        cc: [{ address: 'audit@example.org' }]
    },
    critical: {
        subject: `critical ${marker} disk full`,
        headers: { 'X-Route-Test': 'alpha' }
    }
};
const ALL = Object.keys(MESSAGES);

// Every route also requires the run's marker in the subject, so mail from earlier runs or
// other tests never counts. `expect` lists the messages the route must deliver, no more
const scoped = (conditions: Record<string, unknown>[]): Record<string, unknown>[] =>
    [{ field: 'data.subject', op: 'contains', values: [marker] }].concat(conditions);
const ROUTES = [
    {
        name: 'any-keyword',
        filter: { events: ['messageNew'], conditions: scoped([{ field: 'data.subject', op: 'contains', values: ['urgent', 'critical'] }]) },
        expect: ['urgent', 'critical']
    },
    {
        name: 'keyword-case-must-match',
        filter: {
            events: ['messageNew'],
            conditions: scoped([{ field: 'data.subject', op: 'contains', values: ['urgent', 'critical'], caseSensitive: true }])
        },
        expect: ['critical']
    },
    {
        name: 'not-digest',
        filter: { events: ['messageNew'], conditions: scoped([{ field: 'data.subject', op: 'notContains', values: ['digest'] }]) },
        expect: ['urgent', 'critical']
    },
    {
        name: 'starts-with',
        filter: { events: ['messageNew'], conditions: scoped([{ field: 'data.subject', op: 'startsWith', values: ['weekly'] }]) },
        expect: ['digest']
    },
    {
        name: 'starts-with-mutated',
        filter: { events: ['messageNew'], conditions: scoped([{ field: 'data.subject', op: 'startsWith', values: ['eekly'] }]) },
        expect: []
    },
    {
        name: 'recipient',
        filter: { events: ['messageNew'], conditions: scoped([{ field: 'data.to.address', op: 'equals', values: ['ops@example.com'] }]) },
        expect: ['urgent']
    },
    {
        name: 'recipient-any-case',
        filter: { events: ['messageNew'], conditions: scoped([{ field: 'data.to.address', op: 'equals', values: ['OPS@EXAMPLE.COM'] }]) },
        expect: ['urgent']
    },
    {
        name: 'recipient-case-must-match',
        filter: {
            events: ['messageNew'],
            conditions: scoped([{ field: 'data.to.address', op: 'equals', values: ['OPS@EXAMPLE.COM'], caseSensitive: true }])
        },
        expect: []
    },
    {
        name: 'recipient-mutated',
        filter: { events: ['messageNew'], conditions: scoped([{ field: 'data.to.address', op: 'equals', values: ['ops@example.co'] }]) },
        expect: []
    },
    {
        name: 'not-to-ops',
        filter: { events: ['messageNew'], conditions: scoped([{ field: 'data.to.address', op: 'notEquals', values: ['ops@example.com'] }]) },
        expect: ['digest', 'critical']
    },
    { name: 'cc-set', filter: { events: ['messageNew'], conditions: scoped([{ field: 'data.cc', op: 'exists' }]) }, expect: ['digest'] },
    { name: 'cc-not-set', filter: { events: ['messageNew'], conditions: scoped([{ field: 'data.cc', op: 'notExists' }]) }, expect: ['urgent', 'critical'] },
    {
        name: 'cc-domain',
        filter: { events: ['messageNew'], conditions: scoped([{ field: 'data.cc.address', op: 'endsWith', values: ['@example.org'] }]) },
        expect: ['digest']
    },
    { name: 'has-attachment', filter: { events: ['messageNew'], conditions: scoped([{ field: 'data.attachments', op: 'exists' }]) }, expect: ['urgent'] },
    {
        name: 'pdf-attachment',
        filter: { events: ['messageNew'], conditions: scoped([{ field: 'data.attachments.contentType', op: 'startsWith', values: ['application/pdf'] }]) },
        expect: ['urgent']
    },
    {
        name: 'image-attachment',
        filter: { events: ['messageNew'], conditions: scoped([{ field: 'data.attachments.contentType', op: 'startsWith', values: ['image/'] }]) },
        expect: []
    },
    {
        name: 'header',
        filter: { events: ['messageNew'], conditions: scoped([{ field: 'data.headers.x-route-test', op: 'equals', values: ['alpha'] }]) },
        expect: ['critical']
    },
    {
        name: 'header-mutated',
        filter: { events: ['messageNew'], conditions: scoped([{ field: 'data.headers.x-route-test', op: 'equals', values: ['alph'] }]) },
        expect: []
    },
    {
        name: 'sender-domain',
        filter: { events: ['messageNew'], conditions: scoped([{ field: 'data.from.address', op: 'endsWith', values: ['@example.com'] }]) },
        expect: ALL
    },
    {
        name: 'sender-domain-mutated',
        filter: { events: ['messageNew'], conditions: scoped([{ field: 'data.from.address', op: 'endsWith', values: ['@example.co'] }]) },
        expect: []
    },
    {
        name: 'all-of',
        filter: {
            events: ['messageNew'],
            conditions: scoped([
                { field: 'data.subject', op: 'contains', values: ['urgent', 'critical'] },
                { field: 'data.attachments', op: 'notExists' }
            ])
        },
        expect: ['critical']
    },
    { name: 'inbox', filter: { events: ['messageNew'], paths: ['\\Inbox'], conditions: scoped([]) }, expect: ALL },
    { name: 'other-folder', filter: { events: ['messageNew'], paths: ['Archive'], conditions: scoped([]) }, expect: [] },
    { name: 'other-event', filter: { events: ['messageDeleted'], conditions: scoped([]) }, expect: [] },
    { name: 'this-account', filter: { events: ['messageNew'], accounts: [ACCOUNT], conditions: scoped([]) }, expect: ALL },
    { name: 'other-account', filter: { events: ['messageNew'], accounts: ['someone-else'], conditions: scoped([]) }, expect: [] },
    {
        name: 'template',
        filter: {
            events: ['messageNew'],
            conditions: scoped([{ field: 'data.to.address', op: 'equals', values: ['ops@example.com'] }]),
            template: {
                text: 'Mail from {{data.from.address}}: {{data.subject}}',
                to: '{{data.to.address}}',
                attachment: '{{data.attachments.filename}}',
                missing: '{{data.nothing|"none"}}'
            }
        },
        expect: ['urgent']
    }
];

// Script twins: the same decisions written the way the documentation used to show them
const SCRIPT_ROUTES = [
    {
        name: 'script-any-keyword',
        fn: `return payload.event === 'messageNew' && (payload.data?.subject || '').includes(${JSON.stringify(marker)}) && /urgent|critical/i.test(payload.data?.subject || '');`,
        twin: 'any-keyword'
    },
    {
        name: 'script-recipient',
        fn: `return payload.event === 'messageNew' && (payload.data?.subject || '').includes(${JSON.stringify(marker)}) && (payload.data?.to || []).some(a => (a.address || '').toLowerCase() === 'ops@example.com');`,
        twin: 'recipient'
    }
];

// delivered JSON, read field by field by the assertions
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

let imapkit: ImapKit;
let instance: Instance;
let receiver: RecordingServer;
let ownAddress = '';

before(async () => {
    if (skip) {
        return;
    }
    [receiver, imapkit] = await Promise.all([
        startRecordingServer({}, () => ({ status: 200, body: 'OK' })),
        startImapKit({ users: 1, userPattern: 'user{n}@example.com' })
    ]);
    instance = await startInstance({
        settings: { webhooksEnabled: true, notifyHeaders: ['x-route-test'] },
        env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate }
    });
    const account = imapkit.account(1);
    ownAddress = account.email;
    const created = await instance.api('POST', '/v1/account', { account: ACCOUNT, name: 'Route conditions', ...account });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    await waitForAccountState(instance, ACCOUNT);
});

after(async () => {
    await Promise.allSettled([instance?.stop(), imapkit?.stop(), receiver?.close()]);
});

test('every route is stored as sent, and the script twins are created', { skip }, async () => {
    for (const route of ROUTES) {
        const res = await instance.api('POST', '/v1/webhookRoutes', {
            name: `${route.name} ${marker}`,
            targetUrl: `${receiver.url}/r/${route.name}`,
            filter: route.filter
        });
        assert.equal(res.status, 200, `${route.name}: ${JSON.stringify(res.body)}`);
        const stored = (await instance.api('GET', `/v1/webhookRoutes/webhookRoute/${(res.body as { id: string }).id}`)).body as {
            filter: { conditions: unknown };
        };
        assert.deepEqual(stored.filter.conditions, route.filter.conditions, `${route.name} is stored as sent`);
    }
    for (const route of SCRIPT_ROUTES) {
        const res = await instance.api('POST', '/v1/webhookRoutes', {
            name: `${route.name} ${marker}`,
            targetUrl: `${receiver.url}/r/${route.name}`,
            content: { fn: route.fn }
        });
        assert.equal(res.status, 200, `${route.name}: ${JSON.stringify(res.body)}`);
    }
});

test('every route delivers exactly the messages its filter selects', { skip, timeout: 240000 }, async () => {
    for (const message of Object.values(MESSAGES)) {
        const res = await instance.api('POST', `/v1/account/${ACCOUNT}/submit`, {
            to: [{ address: ownAddress }].concat((message.extraTo || []).map(address => ({ address }))),
            cc: message.cc,
            subject: message.subject,
            text: `Route condition test ${marker}`,
            headers: message.headers,
            attachments: message.attachments
        });
        assert.equal(res.status, 200, JSON.stringify(res.body));
    }
    const keyOf = (subject: string) => ALL.find(key => MESSAGES[key].subject === subject);
    const received = (name: string) =>
        new Set(
            receiver.requests
                .filter(entry => entry.path === `/r/${name}`)
                .map(entry => entry.json as Json | undefined)
                .map(body => keyOf(body && (body.data ? body.data.subject : String(body.text || '').replace(/^Mail from [^:]*: /, ''))))
                .filter(Boolean)
        );
    await waitUntil(async () => received('inbox').size === ALL.length, 'every message produced a messageNew delivery', 180000);
    await new Promise(resolve => setTimeout(resolve, QUIET_PERIOD));
    const wrong: string[] = [];
    for (const route of ROUTES) {
        const got = [...received(route.name)].sort();
        const want = [...route.expect].sort();
        if (JSON.stringify(got) !== JSON.stringify(want)) {
            wrong.push(`${route.name}: got [${got}] want [${want}]`);
        }
    }
    assert.deepEqual(wrong, [], 'routes whose deliveries differ from their filter');
    for (const route of SCRIPT_ROUTES) {
        assert.deepEqual([...received(route.name)].sort(), [...received(route.twin)].sort(), `${route.name} delivers what its code-free twin does`);
    }
});

test('the template route delivers the rendered body, nothing of the payload besides', { skip }, () => {
    const entry = receiver.requests.find(item => item.path === '/r/template');
    assert.ok(entry, 'the template route delivered');
    const body = entry.json as Json;
    assert.deepEqual(Object.keys(body).sort(), ['attachment', 'missing', 'text', 'to']);
    assert.equal(body.text, `Mail from ${ownAddress}: ${MESSAGES.urgent.subject}`);
    assert.ok(Array.isArray(body.to) && body.to.includes('ops@example.com') && body.to.includes(ownAddress), JSON.stringify(body.to));
    assert.deepEqual(body.attachment, ['report.pdf']);
    assert.equal(body.missing, 'none');
});

test('nothing left the machine', { skip }, () => {
    assert.deepEqual(instance.egress.refused, []);
});
