// MIME parsing against a corpus (fixtures/mime, see its README): structure, charsets, encoded words, address lists and
// groups, attachments with RFC 2231 names, related inline images, forwarded messages, a calendar part, format=flowed
// text, a delivery status report, messages with broken or missing MIME headers, and the bounce, complaint and
// autoreply samples whose detection the parsed message reports. Every message is delivered to an
// ImapKit mailbox before the account is added, so the first sync finds them in file order, and each is read back
// through GET /v1/account/{account}/message/{message}?textType=* (and, for a message with HTML, its webSafeHtml
// rendering) and compared with goldens/mime-parsing.json (recorded from a Node build with UPDATE_GOLDENS=1).
//
// Comparison rule: the whole message object, without what only identifies a message to this instance (ids, the uid,
// the arrival time, encoded sizes; the arrival time is fixed anyway, as messages without a Date header are dated by it) and with the HTML text whitespace-normalized; every other member must match
// exactly. Needs running workers.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { listMessages, waitForAccountState, waitUntil } from '../src/fixtures/poll.ts';
import { startWebhookReceiver, type WebhookReceiver } from '../src/fixtures/webhooks.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the workers';

const ACCOUNT = 'mime-parsing';
const CORPUS = new URL('../fixtures/mime/', import.meta.url);
const GOLDEN_URL = new URL('../goldens/mime-parsing.json', import.meta.url);
const EVENTS_GOLDEN_URL = new URL('../goldens/detection-events.json', import.meta.url);
// delivered again once the account is connected, so their detection events are announced
const DETECTION = [
    'bounce-delayed.eml',
    'bounce-zoho.eml',
    'calendar.eml',
    'complaint-dmarc.eml',
    'complaint-optout.eml',
    'complaint-standard-arf.eml',
    'mailparser-delivery-status.eml',
    'otp-token.eml'
];
const FILES = readdirSync(CORPUS)
    .filter(name => name.endsWith('.eml'))
    .sort();
// members that only identify a message to this instance
const VOLATILE = new Set(['id', 'emailId', 'threadId', 'uid', 'internalDate', 'encodedSize', 'bounceMessage', 'complaintMessage', 'attachment']);

// message details, read member by member
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

let imapkit: ImapKit;
let instance: Instance;
let webhooks: WebhookReceiver;

before(async () => {
    if (skip) {
        return;
    }
    imapkit = await startImapKit({ users: 1, userPattern: 'user{n}@example.com' });
    for (const name of FILES) {
        // a fixed arrival time: a message without a Date header is dated by it
        await imapkit.deliver(imapkit.account(1).email, 'INBOX', readFileSync(new URL(name, CORPUS)), [], '01-Dec-2026 09:00:00 +0000');
    }
    webhooks = await startWebhookReceiver();
    instance = await startInstance({
        settings: {
            webhooksEnabled: true,
            webhooks: webhooks.url,
            webhookEvents: ['messageNew', 'messageBounce', 'messageComplaint'],
            // calendar events and the OTP-Token passcode ride on messageNew only when asked for
            notifyCalendarEvents: true,
            notifyHeaders: ['OTP-Token']
        },
        env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate }
    });
    const created = await instance.api('POST', '/v1/account', { account: ACCOUNT, name: 'MIME', ...imapkit.account(1) });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    await waitForAccountState(instance, ACCOUNT);
});

after(async () => {
    await Promise.allSettled([instance?.stop(), imapkit?.stop(), webhooks?.close()]);
});

function stable(value: Json): Json {
    if (Array.isArray(value)) {
        return value.map(stable);
    }
    if (value && typeof value === 'object') {
        return Object.fromEntries(
            Object.entries(value)
                .filter(([key]) => !VOLATILE.has(key))
                .map(([key, entry]) => [
                    key,
                    key === 'html' && typeof entry === 'string' ? entry.replace(/>\s+</g, '><').replace(/\s+/g, ' ').trim() : stable(entry)
                ])
        );
    }
    return value;
}

test('every message of the corpus parses as the golden records', { skip, timeout: 120000 }, async () => {
    const listed = await waitUntil(async () => {
        const messages = (await listMessages(instance, ACCOUNT, 'INBOX')) as (Json & { uid: number })[];
        return messages.length === FILES.length && messages;
    }, `all ${FILES.length} messages are listed`);
    const byUid = [...listed].sort((a, b) => a.uid - b.uid);

    const parsed: Record<string, Json> = {};
    for (const [i, name] of FILES.entries()) {
        const res = await instance.api('GET', `/v1/account/${ACCOUNT}/message/${encodeURIComponent(byUid[i].id)}?textType=*&markAsSeen=false`);
        assert.equal(res.status, 200, `${name}: ${JSON.stringify(res.body)}`);
        parsed[name] = stable(res.body);
        // the HTML as EmailEngine serves it for display: scripts, handlers and unsafe URLs gone, quoted history folded
        if ((res.body as { text?: { html?: string } }).text?.html) {
            const safe = await instance.api('GET', `/v1/account/${ACCOUNT}/message/${encodeURIComponent(byUid[i].id)}?webSafeHtml=true&markAsSeen=false`);
            assert.equal(safe.status, 200, `${name} web-safe: ${JSON.stringify(safe.body)}`);
            parsed[name].webSafeHtml = stable({ html: (safe.body as { text: { html: string } }).text.html }).html;
        }
    }

    if (process.env.UPDATE_GOLDENS === '1') {
        writeFileSync(GOLDEN_URL, JSON.stringify(parsed, null, 4) + '\n');
        return;
    }
    assert.ok(existsSync(GOLDEN_URL), 'goldens/mime-parsing.json exists (record it with UPDATE_GOLDENS=1)');
    const golden = JSON.parse(readFileSync(GOLDEN_URL, 'utf8')) as Record<string, Json>;
    const differences: string[] = [];
    for (const name of new Set([...Object.keys(golden), ...Object.keys(parsed)])) {
        const expected = JSON.stringify(golden[name]);
        const actual = JSON.stringify(parsed[name]);
        if (expected !== actual) {
            differences.push(`${name}:\n      golden ${expected}\n      parsed ${actual}`);
        }
    }
    assert.deepEqual(differences, [], `messages that parse differently:\n  ${differences.join('\n  ')}`);
});

test('detection samples delivered to a connected account announce what the golden records', { skip, timeout: 120000 }, async () => {
    // arriving after the account was added, or nothing is announced, and at a fixed time, as a message without a Date
    // header is dated by it
    for (const name of DETECTION) {
        await imapkit.deliver(imapkit.account(1).email, 'INBOX', readFileSync(new URL(name, CORPUS)), [], '01-Jan-2030 09:00:00 +0000');
    }
    // a messageNew for each sample, plus the bounces and complaints among them
    await waitUntil(
        async () =>
            webhooks.received().filter(hook => hook.account === ACCOUNT && hook.event === 'messageNew').length >= DETECTION.length && webhooks.received(),
        'the detection events were announced',
        60000
    );
    // a short quiet period for anything announced late
    await new Promise(resolve => setTimeout(resolve, 3000));
    const events = webhooks
        .received()
        .filter(hook => hook.account === ACCOUNT)
        .map(hook => ({ event: hook.event, data: stable(hook.data) }))
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

    if (process.env.UPDATE_GOLDENS === '1') {
        writeFileSync(EVENTS_GOLDEN_URL, JSON.stringify(events, null, 4) + '\n');
        return;
    }
    assert.ok(existsSync(EVENTS_GOLDEN_URL), 'goldens/detection-events.json exists (record it with UPDATE_GOLDENS=1)');
    assert.deepEqual(events, JSON.parse(readFileSync(EVENTS_GOLDEN_URL, 'utf8')));
});
