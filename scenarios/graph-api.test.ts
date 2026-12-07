// The Microsoft Graph backend against ImapKit's Graph emulator (the `oauth.microsoft` option): an Outlook OAuth app
// and an account added over the API with a refresh token the emulator issued, the Entra ID and Graph requests moved
// to the emulator with EENGINE_MICROSOFT_LOGIN_URL and EENGINE_MICROSOFT_GRAPH_URL, and a message delivered to the
// account announced by the periodic recovery pass (no Service URL, so no change subscription). Needs running workers,
// so a run without a license skips it, and an ImapKit with the Graph emulator.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { startWebhookReceiver, type WebhookReceiver } from '../src/fixtures/webhooks.ts';

const CLIENT_ID = 'emailengine-conformance';
const CLIENT_SECRET = 'conformance-secret';
const REDIRECT = 'http://127.0.0.1:3000/oauth';
const GRAPH_SCOPE = 'https://graph.microsoft.com/Mail.ReadWrite';

// The emulator came after ImapKit 6.0.0. Detected by what it does rather than by the version: a server built with
// oauth.microsoft (never started, so it opens no port) knows the Graph scope only when the installed ImapKit has it
async function hasGraphEmulator(): Promise<boolean> {
    const { default: imapkitServer } = await import('imapkit');
    const probe = imapkitServer({ oauth: { microsoft: true } } as Parameters<typeof imapkitServer>[0]);
    return Object.hasOwn((probe as unknown as { oauth: { scopes: Record<string, string> } }).oauth.scopes, GRAPH_SCOPE);
}

const skip = !ciLicenseToken()
    ? 'needs a license (EE_CI_LICENSE_TOKEN) for the workers'
    : !(await hasGraphEmulator())
      ? 'needs an ImapKit with the Graph emulator'
      : false;

const OUTLOOK_STORAGE = {
    INBOX: {},
    '': {
        folders: {
            'Sent Items': { 'special-use': '\\Sent' },
            'Deleted Items': { 'special-use': '\\Trash' },
            Drafts: { 'special-use': '\\Drafts' },
            'Junk Email': { 'special-use': '\\Junk' }
        }
    }
};

let imapkit: ImapKit;
let webhooks: WebhookReceiver;
let instance: Instance;

/** The authorization code flow of a confidential client, the way EmailEngine's own consent redirect would run it */
async function refreshTokenFor(user: string): Promise<string> {
    const authorize = new URL('/common/oauth2/v2.0/authorize', imapkit.oauthUrl!);
    authorize.search = new URLSearchParams({
        response_type: 'code',
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT,
        // what EmailEngine's consent page asks for an api app: reading and changing mail, and sending it
        scope: `openid offline_access ${GRAPH_SCOPE} https://graph.microsoft.com/Mail.Send`,
        login_hint: user
    }).toString();
    const consent = await fetch(authorize, { redirect: 'manual' });
    const code = new URL(consent.headers.get('location') || 'http://invalid/').searchParams.get('code');
    assert.ok(code, `no code: ${consent.status} ${await consent.text()}`);
    const tokens = await fetch(new URL('/common/oauth2/v2.0/token', imapkit.oauthUrl!), {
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
        users: 2,
        userPattern: 'user{n}@example.com',
        options: {
            storage: OUTLOOK_STORAGE,
            oauth: { microsoft: true, consent: 'approve', clients: { [CLIENT_ID]: { secret: CLIENT_SECRET, redirectUris: [REDIRECT] } } }
        }
    });
    webhooks = await startWebhookReceiver();
    instance = await startInstance({
        settings: { webhooksEnabled: true, webhooks: webhooks.url, webhookEvents: ['*'] },
        env: { EENGINE_MICROSOFT_LOGIN_URL: imapkit.oauthUrl!, EENGINE_MICROSOFT_GRAPH_URL: imapkit.oauthUrl!, EENGINE_OUTLOOK_FALLBACK_POLL_INTERVAL: '10s' }
    });
});

after(async () => {
    await Promise.allSettled([instance?.stop(), webhooks?.close(), imapkit?.stop()]);
});

test('a Graph account syncs from the emulator and announces a delivered message', { skip, timeout: 240000 }, async () => {
    const app = await instance.api('POST', '/v1/oauth2', {
        provider: 'outlook',
        name: 'Graph emulator',
        baseScopes: 'api',
        authority: 'common',
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        redirectUrl: REDIRECT
    });
    assert.equal(app.status, 200, JSON.stringify(app.body));
    const appId = (app.body as { id: string }).id;

    const { user } = imapkit.user(1);
    const created = await instance.api('POST', '/v1/account', {
        account: 'graph-api',
        name: 'Graph API',
        email: user,
        oauth2: { provider: appId, auth: { user }, refreshToken: await refreshTokenFor(user) }
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    await webhooks.waitFor('accountInitialized', 'graph-api', undefined, 90000);

    await imapkit.deliver(user, 'INBOX', 'From: sender@example.com\r\nTo: user1@example.com\r\nSubject: Through Microsoft Graph\r\n\r\nHello over REST\r\n');
    const arrived = await webhooks.waitFor('messageNew', 'graph-api', hook => hook.data?.subject === 'Through Microsoft Graph', 90000);

    const message = await instance.api('GET', `/v1/account/graph-api/message/${encodeURIComponent(arrived.data.id)}?textType=*`);
    assert.equal(message.status, 200, JSON.stringify(message.body));
    assert.match(JSON.stringify(message.body), /Hello over REST/);
});

test('later passes do not announce the message again, and Run sync takes a start within 30 days only', { skip, timeout: 120000 }, async () => {
    // ported from EmailEngine's outlook-polling integration test: two more 10 s passes find it again and must not
    // announce it twice
    await new Promise(resolve => setTimeout(resolve, 25000));
    const announced = webhooks
        .received()
        .filter(hook => hook.account === 'graph-api' && hook.event === 'messageNew' && hook.data?.subject === 'Through Microsoft Graph');
    assert.equal(announced.length, 1, 'announced once');

    const manualPasses = async () => {
        const res = await fetch(`${instance.baseUrl}/metrics`, { headers: { Authorization: `Bearer ${instance.token}` } });
        const line = (await res.text()).split('\n').find(entry => entry.startsWith('outlook_missed_recovery{') && entry.includes('reason="manual"'));
        return line ? Number(line.split(' ').pop()) : 0;
    };
    const before = await manualPasses();
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const recent = await instance.api('PUT', '/v1/account/graph-api/sync', { sync: true, since: hourAgo });
    assert.equal(recent.status, 200, JSON.stringify(recent.body));
    assert.equal((recent.body as { sync: boolean }).sync, true);
    const deadline = Date.now() + 20000;
    while ((await manualPasses()) <= before) {
        assert.ok(Date.now() < deadline, 'the manual pass ran');
        await new Promise(resolve => setTimeout(resolve, 250));
    }
    assert.equal(
        (await instance.api('PUT', '/v1/account/graph-api/sync', { sync: true, since: new Date(Date.now() - 40 * 86400000).toISOString() })).status,
        400
    );
    assert.equal((await instance.api('PUT', '/v1/account/graph-api/sync', { sync: true, since: new Date(Date.now() + 3600000).toISOString() })).status, 400);
});

test('a message submitted for the Graph account is sent through sendMail and reaches its recipient', { skip, timeout: 120000 }, async () => {
    const { user: recipient } = imapkit.user(2);
    const queued = await instance.api('POST', '/v1/account/graph-api/submit', {
        from: { address: imapkit.user(1).user },
        to: [{ address: recipient }],
        subject: 'Sent through Graph',
        text: 'Hello from EmailEngine'
    });
    assert.equal(queued.status, 200, JSON.stringify(queued.body));
    await webhooks.waitFor('messageSent', 'graph-api', undefined, 60000);

    const messages = (await imapkit.rest('GET', `/v1/accounts/${encodeURIComponent(recipient)}/mailboxes/INBOX/messages?raw=true`)) as { raw: string }[];
    const sources = messages.map(message => Buffer.from(message.raw, 'base64').toString());
    assert.ok(
        sources.some(source => /Subject: Sent through Graph/.test(source)),
        sources.join(' | ').slice(0, 600)
    );
});

test('an uploaded Outlook draft is submitted by its id, arrives, and leaves Drafts', { skip, timeout: 120000 }, async () => {
    // ported from EmailEngine's draft-submit-api integration test (the MS Graph half)
    const { user } = imapkit.user(1);
    const subject = `Outlook draft submit ${Date.now()}`;
    const uploaded = await instance.api('POST', '/v1/account/graph-api/message', {
        path: '\\Drafts',
        flags: ['\\Draft'],
        from: { name: 'Draft Submit', address: user },
        to: [{ name: 'Draft Submit', address: user }],
        subject,
        text: 'Outlook draft body',
        html: '<p>Outlook draft body</p>'
    });
    assert.equal(uploaded.status, 200, JSON.stringify(uploaded.body));
    const draft = uploaded.body as { id: string; messageId: string };
    assert.ok(draft.messageId, 'the upload returns the Message-ID of the draft');
    const submitted = await instance.api('POST', `/v1/account/graph-api/message/${draft.id}/submit`, {});
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const answer = submitted.body as { response: string; queueId: string };
    assert.equal(answer.response, 'Queued for delivery');
    await webhooks.waitFor('messageSent', 'graph-api', hook => hook.data?.queueId === answer.queueId, 60000);

    const listing = async (path: string) =>
        (
            (await instance.api('GET', `/v1/account/graph-api/messages?path=${encodeURIComponent(path)}`)).body as {
                messages?: { id: string; subject: string; messageId: string }[];
            }
        ).messages || [];
    const deadline = Date.now() + 60000;
    while (!(await listing('INBOX')).some(message => message.subject === subject)) {
        assert.ok(Date.now() < deadline, 'the sent draft arrives in INBOX');
        await new Promise(resolve => setTimeout(resolve, 500));
    }
    assert.ok(!(await listing('\\Drafts')).some(message => message.messageId === draft.messageId), 'the draft left Drafts');

    const inboxMessage = (await listing('INBOX'))[0];
    const notDraft = await instance.api('POST', `/v1/account/graph-api/message/${inboxMessage.id}/submit`, {});
    assert.equal(notDraft.status, 400);
    assert.equal((notDraft.body as { code: string }).code, 'MessageNotDraft');
});

test('a Graph message is read, searched, flagged and deleted through the API', { skip, timeout: 60000 }, async () => {
    // ported from EmailEngine's api-test integration test (the Outlook message operations)
    const listing = (await instance.api('GET', '/v1/account/graph-api/messages?path=INBOX')).body as { messages?: { id: string; subject: string }[] };
    const target = (listing.messages || []).find(message => message.subject === 'Through Microsoft Graph');
    assert.ok(target, 'the delivered message is listed');
    const id = encodeURIComponent(target.id);

    const details = await instance.api('GET', `/v1/account/graph-api/message/${id}`);
    assert.equal(details.status, 200, JSON.stringify(details.body));
    assert.equal((details.body as { subject: string }).subject, 'Through Microsoft Graph');
    assert.ok((details.body as { from?: unknown }).from);

    const text = await instance.api('GET', `/v1/account/graph-api/text/${id}`);
    assert.equal(text.status, 200, JSON.stringify(text.body));
    assert.match(JSON.stringify(text.body), /Hello over REST/);

    const source = await fetch(`${instance.baseUrl}/v1/account/graph-api/message/${id}/source`, { headers: { Authorization: `Bearer ${instance.token}` } });
    assert.equal(source.status, 200);
    assert.match(await source.text(), /Subject: Through Microsoft Graph/);

    const search = await instance.api('POST', '/v1/account/graph-api/search?path=INBOX', { search: { unseen: true } });
    assert.equal(search.status, 200, JSON.stringify(search.body));
    assert.ok(Array.isArray((search.body as { messages?: unknown[] }).messages));

    const flagged = await instance.api('PUT', `/v1/account/graph-api/message/${id}`, { flags: { add: ['\\Seen'] } });
    assert.equal(flagged.status, 200, JSON.stringify(flagged.body));
    assert.ok((flagged.body as { flags?: unknown }).flags);

    const deleted = await instance.api('DELETE', `/v1/account/graph-api/message/${id}`);
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    assert.ok((deleted.body as { deleted?: boolean }).deleted);
});

test('nothing left the machine', { skip }, () => {
    assert.deepEqual(instance.egress.refused, []);
});
