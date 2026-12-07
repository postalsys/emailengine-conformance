// The Gmail API backend against ImapKit's Gmail emulator (the `oauth.google` option): an OAuth app and an account
// added over the API with a refresh token the emulator issued, every Google request moved to the emulator with
// EENGINE_GOOGLE_API_URL, and a message delivered to the account announced through the history API (polling, no
// Pub/Sub). Needs running workers, so a run without a license skips it, and an ImapKit with the Gmail emulator.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { listMessages, waitForMessage } from '../src/fixtures/poll.ts';
import { startWebhookReceiver, type WebhookReceiver } from '../src/fixtures/webhooks.ts';

const CLIENT_ID = 'emailengine-conformance';
const CLIENT_SECRET = 'conformance-secret';
const REDIRECT = 'http://127.0.0.1:3000/oauth';
const GMAIL_SCOPE = 'https://mail.google.com/';

// The emulator came after ImapKit 6.0.0. Detected by what it does rather than by the version: a server built with
// oauth.google (never started, so it opens no port) knows the Gmail scope only when the installed ImapKit has it
async function hasGmailEmulator(): Promise<boolean> {
    const { default: imapkitServer } = await import('imapkit');
    const probe = imapkitServer({ oauth: { google: true } } as Parameters<typeof imapkitServer>[0]);
    return Object.hasOwn((probe as unknown as { oauth: { scopes: Record<string, string> } }).oauth.scopes, GMAIL_SCOPE);
}

const skip = !ciLicenseToken()
    ? 'needs a license (EE_CI_LICENSE_TOKEN) for the workers'
    : !(await hasGmailEmulator())
      ? 'needs an ImapKit with the Gmail emulator'
      : false;

const GMAIL_STORAGE = {
    INBOX: {},
    '': {
        folders: {
            '[Gmail]': {
                flags: ['\\Noselect'],
                folders: {
                    'All Mail': { 'special-use': '\\All' },
                    Sent: { 'special-use': '\\Sent' },
                    Drafts: { 'special-use': '\\Drafts' },
                    Trash: { 'special-use': '\\Trash' },
                    Spam: { 'special-use': '\\Junk' }
                }
            }
        }
    }
};

let imapkit: ImapKit;
// the OAuth app the accounts use, created by the first test
let appId: string;
let webhooks: WebhookReceiver;
let instance: Instance;

/** The authorization code flow of a confidential client, the way EmailEngine's own consent redirect would run it */
async function refreshTokenFor(user: string, scope = `openid email offline_access ${GMAIL_SCOPE}`): Promise<string> {
    const authorize = new URL('/o/oauth2/v2/auth', imapkit.oauthUrl!);
    authorize.search = new URLSearchParams({
        response_type: 'code',
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT,
        scope,
        access_type: 'offline',
        login_hint: user
    }).toString();
    const consent = await fetch(authorize, { redirect: 'manual' });
    const code = new URL(consent.headers.get('location') || 'http://invalid/').searchParams.get('code');
    assert.ok(code, `no code: ${consent.status} ${await consent.text()}`);
    const tokens = await fetch(new URL('/token', imapkit.oauthUrl!), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: CLIENT_ID, client_secret: CLIENT_SECRET })
    });
    const body = (await tokens.json()) as { refresh_token?: string };
    assert.ok(body.refresh_token, JSON.stringify(body));
    return body.refresh_token;
}

before(async () => {
    if (skip) {
        return;
    }
    imapkit = await startImapKit({
        users: 3,
        userPattern: 'user{n}@example.com',
        options: {
            storage: GMAIL_STORAGE,
            oauth: { google: true, consent: 'approve', clients: { [CLIENT_ID]: { secret: CLIENT_SECRET, redirectUris: [REDIRECT] } } }
        }
    });
    webhooks = await startWebhookReceiver();
    instance = await startInstance({
        settings: { webhooksEnabled: true, webhooks: webhooks.url, webhookEvents: ['*'] },
        env: { EENGINE_GOOGLE_API_URL: imapkit.oauthUrl!, EENGINE_GMAIL_FALLBACK_POLL_INTERVAL: '2s' }
    });
});

after(async () => {
    await Promise.allSettled([instance?.stop(), webhooks?.close(), imapkit?.stop()]);
});

test('a Gmail API account syncs from the emulator and announces a delivered message', { skip, timeout: 240000 }, async () => {
    const app = await instance.api('POST', '/v1/oauth2', {
        provider: 'gmail',
        name: 'Gmail emulator',
        baseScopes: 'api',
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        redirectUrl: REDIRECT
    });
    assert.equal(app.status, 200, JSON.stringify(app.body));
    appId = (app.body as { id: string }).id;

    const { user } = imapkit.user(1);
    const created = await instance.api('POST', '/v1/account', {
        account: 'gmail-api',
        name: 'Gmail API',
        email: user,
        oauth2: { provider: appId, auth: { user }, refreshToken: await refreshTokenFor(user) }
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    await webhooks.waitFor('accountInitialized', 'gmail-api', undefined, 90000);

    await imapkit.deliver(user, 'INBOX', 'From: sender@example.com\r\nTo: user1@example.com\r\nSubject: Through the Gmail API\r\n\r\nHello over REST\r\n');
    const arrived = await webhooks.waitFor('messageNew', 'gmail-api', hook => hook.data?.subject === 'Through the Gmail API', 90000);

    const message = await instance.api('GET', `/v1/account/gmail-api/message/${encodeURIComponent(arrived.data.id)}?textType=*`);
    assert.equal(message.status, 200, JSON.stringify(message.body));
    assert.match(JSON.stringify(message.body), /Hello over REST/);
});

test('a message one Gmail account sends is found by the other through the history poll', { skip, timeout: 120000 }, async () => {
    // ported from EmailEngine's gmail-polling integration test: the app has no Pub/Sub app, so only the poll can find it
    const { user: sender } = imapkit.user(2);
    const added = await instance.api('POST', '/v1/account', {
        account: 'gmail-sender',
        name: 'Gmail sender',
        email: sender,
        oauth2: { provider: appId, auth: { user: sender }, refreshToken: await refreshTokenFor(sender) }
    });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    await webhooks.waitFor('accountInitialized', 'gmail-sender', undefined, 90000);

    const originalMessageId = `<poll-${Date.now()}@example.com>`;
    const queued = await instance.api('POST', '/v1/account/gmail-sender/submit', {
        to: [{ name: 'Poll Account 1', address: imapkit.user(1).user }],
        subject: 'Polling proof',
        text: 'This message must be detected by the first account through the poll.',
        messageId: originalMessageId
    });
    assert.equal(queued.status, 200, JSON.stringify(queued.body));
    const sent = await webhooks.waitFor('messageSent', 'gmail-sender', hook => hook.data?.originalMessageId === originalMessageId, 60000);
    const found = await webhooks.waitFor('messageNew', 'gmail-api', hook => hook.data?.subject?.trim() === 'Polling proof', 60000);
    assert.ok(sent.data.messageId);
    assert.equal(found.data.subject.trim(), 'Polling proof');
});

test('a reply by reference reaches the original sender, threaded to the message it answers', { skip, timeout: 120000 }, async () => {
    // ported from EmailEngine's api-test integration test: gmail-api answers the message gmail-sender sent it
    const listing = (await instance.api('GET', '/v1/account/gmail-api/messages?path=INBOX')).body as {
        messages?: { id: string; subject: string; messageId: string }[];
    };
    const original = (listing.messages || []).find(message => message.subject?.trim() === 'Polling proof');
    assert.ok(original, 'the message to answer is listed');
    const messageId = `<reply-${Date.now()}@example.com>`;
    const queued = await instance.api('POST', '/v1/account/gmail-api/submit', {
        reference: { message: original.id, action: 'reply', inline: true },
        text: 'Keedu kartul! \u{1F35F}',
        html: '<b>Keedu kartul! \u{1F35F}</b>',
        messageId
    });
    assert.equal(queued.status, 200, JSON.stringify(queued.body));
    const sent = await webhooks.waitFor('messageSent', 'gmail-api', hook => hook.data?.originalMessageId === messageId, 60000);
    const received = await webhooks.waitFor('messageNew', 'gmail-sender', hook => hook.data?.messageId === sent.data.messageId, 60000);
    assert.equal(received.data.subject.trim(), 'Re: Polling proof');
    assert.equal(received.data.inReplyTo, original.messageId);
});

test('an account whose app only asks to send is send-only, and its submissions go out', { skip, timeout: 120000 }, async () => {
    // ported from EmailEngine's sendonly integration test: gmail.send instead of gmail.modify
    const app = await instance.api('POST', '/v1/oauth2', {
        provider: 'gmail',
        name: 'Gmail send-only',
        baseScopes: 'api',
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        extraScopes: ['gmail.send'],
        skipScopes: ['gmail.modify'],
        redirectUrl: REDIRECT
    });
    assert.equal(app.status, 200, JSON.stringify(app.body));
    const { user } = imapkit.user(3);
    const refreshToken = await refreshTokenFor(user, 'openid email offline_access https://www.googleapis.com/auth/gmail.send');
    const added = await instance.api('POST', '/v1/account', {
        account: 'gmail-sendonly',
        name: 'Send only',
        email: user,
        oauth2: { provider: (app.body as { id: string }).id, auth: { user }, refreshToken }
    });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    assert.equal((added.body as { state: string }).state, 'new');

    const deadline = Date.now() + 90000;
    let data: { state: string; sendOnly?: boolean } = { state: 'new' };
    while (data.state !== 'connected') {
        assert.ok(!['authenticationError', 'connectError'].includes(data.state), `the account reached ${data.state}`);
        assert.ok(Date.now() < deadline, 'the send-only account connects');
        await new Promise(resolve => setTimeout(resolve, 500));
        data = (await instance.api('GET', '/v1/account/gmail-sendonly')).body as typeof data;
    }
    assert.equal(data.sendOnly, true, 'detected as send-only');
    // reading is refused on a send-only account
    for (const path of [
        '/v1/account/gmail-sendonly/mailboxes',
        '/v1/account/gmail-sendonly/messages?path=INBOX',
        '/v1/account/gmail-sendonly/message/AAAAAQAAAAE'
    ]) {
        const refused = await instance.api('GET', path);
        assert.equal(refused.status, 403, `${path}: ${JSON.stringify(refused.body)}`);
        assert.ok((refused.body as { error?: string }).error);
    }

    const messageId = `<sendonly-${Date.now()}@example.com>`;
    const queued = await instance.api('POST', '/v1/account/gmail-sendonly/submit', {
        to: [{ name: 'Recipient', address: imapkit.user(1).user }],
        subject: 'Send-only proof',
        text: 'Sent from a send-only account',
        messageId
    });
    assert.equal(queued.status, 200, JSON.stringify(queued.body));
    assert.ok((queued.body as { messageId: string }).messageId);
    await webhooks.waitFor('messageSent', 'gmail-sendonly', hook => hook.data?.originalMessageId === messageId, 60000);
});

test('an uploaded Gmail draft is submitted by its id and moves from Drafts to Sent', { skip, timeout: 120000 }, async () => {
    // ported from EmailEngine's draft-submit-api integration test (the uploaded-draft path)
    const { user } = imapkit.user(1);
    const messageId = `<draft-gmail-${Date.now()}@example.com>`;
    const subject = `Gmail draft submit ${Date.now()}`;
    const uploaded = await instance.api('POST', '/v1/account/gmail-api/message', {
        path: '\\Drafts',
        flags: ['\\Draft'],
        from: { name: 'Draft Submit', address: user },
        to: [{ name: 'Draft Submit', address: user }],
        subject,
        text: 'Draft submit body',
        html: '<p>Draft submit body</p>',
        messageId
    });
    assert.equal(uploaded.status, 200, JSON.stringify(uploaded.body));
    const submitted = await instance.api('POST', `/v1/account/gmail-api/message/${(uploaded.body as { id: string }).id}/submit`, {});
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const answer = submitted.body as { response: string; messageId: string; queueId: string };
    assert.equal(answer.response, 'Queued for delivery');
    assert.equal(answer.messageId, messageId, 'the draft keeps its Message-ID');
    await webhooks.waitFor('messageSent', 'gmail-api', hook => hook.data?.queueId === answer.queueId, 60000);

    const sentCopy = await waitForMessage(instance, 'gmail-api', '\\Sent', message => message.subject === subject);
    assert.ok(!(await listMessages(instance, 'gmail-api', '\\Drafts')).some(message => message.messageId === messageId), 'the draft left Drafts');

    const notDraft = await instance.api('POST', `/v1/account/gmail-api/message/${sentCopy.id}/submit`, {});
    assert.equal(notDraft.status, 400);
    assert.equal((notDraft.body as { code: string }).code, 'MessageNotDraft');
});

test('a draft made in Gmail is submitted by its message id and sent with drafts.send', { skip, timeout: 120000 }, async () => {
    // ported from EmailEngine's draft-submit-api integration test (the native draft): the draft is made with the
    // Gmail API itself, the way another client would make it, and EmailEngine sends it by its message id
    const { user } = imapkit.user(1);
    const exchanged = await fetch(new URL('/token', imapkit.oauthUrl!), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: await refreshTokenFor(user),
            client_id: CLIENT_ID,
            client_secret: CLIENT_SECRET
        })
    });
    const accessToken = ((await exchanged.json()) as { access_token: string }).access_token;
    const gmail = (method: string, path: string, body?: unknown) =>
        fetch(new URL(`/gmail/v1/users/me/${path}`, imapkit.oauthUrl!), {
            method,
            headers: { Authorization: `Bearer ${accessToken}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
            ...(body ? { body: JSON.stringify(body) } : {})
        });

    const subject = `Gmail native draft ${Date.now()}`;
    const raw = [`From: ${user}`, `To: ${user}`, `Subject: ${subject}`, 'Content-Type: text/plain; charset=utf-8', '', 'Native draft body'].join('\r\n');
    const created = await gmail('POST', 'drafts', { message: { raw: Buffer.from(raw).toString('base64url') } });
    assert.equal(created.status, 200);
    const draft = (await created.json()) as { id: string; message: { id: string } };

    const submitted = await instance.api('POST', `/v1/account/gmail-api/message/${draft.message.id}/submit`, {});
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const answer = submitted.body as { messageId: string; queueId: string };
    assert.ok(answer.messageId, 'the queued message carries the Message-ID of the draft');
    const sent = await webhooks.waitFor('messageSent', 'gmail-api', hook => hook.data?.queueId === answer.queueId, 60000);
    assert.equal(sent.data.originalMessageId, answer.messageId);
    await waitForMessage(instance, 'gmail-api', '\\Sent', message => message.subject === subject);
    assert.equal((await gmail('GET', `drafts/${draft.id}`)).status, 404, 'the draft resource is gone after sending');
});

test('nothing left the machine', { skip }, () => {
    assert.deepEqual(instance.egress.refused, []);
});
