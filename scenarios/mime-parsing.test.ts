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
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { waitForAccountState, waitUntil } from '../src/fixtures/poll.ts';
import { corpusDifferences, deliverCorpus, MIME_GOLDEN, readCorpus, readSample, stable } from '../src/fixtures/mime-corpus.ts';
import { startWebhookReceiver, type WebhookReceiver } from '../src/fixtures/webhooks.ts';
import { goldenUrl } from '../src/goldens.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the workers';

const ACCOUNT = 'mime-parsing';
const EVENTS_GOLDEN_URL = goldenUrl('detection-events.json');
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
let imapkit: ImapKit;
let instance: Instance;
let webhooks: WebhookReceiver;

before(async () => {
    if (skip) {
        return;
    }
    imapkit = await startImapKit({ users: 1, userPattern: 'user{n}@example.com' });
    await deliverCorpus(imapkit, imapkit.account(1).email);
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

test('every message of the corpus parses as the golden records', { skip, timeout: 120000 }, async () => {
    const parsed = await readCorpus(instance, ACCOUNT);
    if (process.env.UPDATE_GOLDENS === '1') {
        writeFileSync(MIME_GOLDEN, JSON.stringify(parsed, null, 4) + '\n');
        return;
    }
    assert.ok(existsSync(MIME_GOLDEN), 'goldens/mime-parsing.json exists (record it with UPDATE_GOLDENS=1)');
    const differences = corpusDifferences(JSON.parse(readFileSync(MIME_GOLDEN, 'utf8')), parsed);
    assert.deepEqual(differences, [], `messages that parse differently:\n  ${differences.join('\n  ')}`);
});

test('detection samples delivered to a connected account announce what the golden records', { skip, timeout: 120000 }, async () => {
    // arriving after the account was added, or nothing is announced, and at a fixed time, as a message without a Date
    // header is dated by it
    for (const name of DETECTION) {
        await imapkit.deliver(imapkit.account(1).email, 'INBOX', readSample(name), [], '01-Jan-2030 09:00:00 +0000');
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
