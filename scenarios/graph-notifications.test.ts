// Graph change notifications against ImapKit's Graph emulator: with a Service URL set, EmailEngine subscribes to the
// account's messages, the emulator validates EmailEngine's notification URL the way Graph does, and a message
// delivered to the account is announced from the notification it posts. The recovery pass is off, so nothing else can
// find the message. Needs running workers and an ImapKit with the Graph emulator's subscriptions.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { startWebhookReceiver, type WebhookReceiver } from '../src/fixtures/webhooks.ts';
import { waitUntil } from '../src/fixtures/poll.ts';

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
        env: { EENGINE_MICROSOFT_LOGIN_URL: imapkit.oauthUrl!, EENGINE_MICROSOFT_GRAPH_URL: imapkit.oauthUrl!, EENGINE_OUTLOOK_FALLBACK_POLL_INTERVAL: '0' }
    });
});

after(async () => {
    await Promise.allSettled([instance?.stop(), webhooks?.close(), imapkit?.stop()]);
});

test('a Graph account subscribes to its messages and announces a delivered message from the notification', { skip, timeout: 240000 }, async () => {
    // where the emulator posts the validation and the notifications: this instance itself
    const saved = await instance.api('POST', '/v1/settings', { serviceUrl: instance.baseUrl });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));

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
        account: 'graph-notify',
        name: 'Graph API',
        email: user,
        oauth2: { provider: appId, auth: { user }, refreshToken: await refreshTokenFor(user) }
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    await webhooks.waitFor('accountInitialized', 'graph-notify', undefined, 90000);
    // accountInitialized can come before the change subscription exists, and a message delivered in between is never
    // notified (the recovery pass is off): wait until the build reports the subscription created
    await waitUntil(
        async () => {
            const account = (await instance.api('GET', '/v1/account/graph-notify')).body as {
                outlookSubscription?: { id?: string; state?: { state?: string } };
            };
            return !!account.outlookSubscription?.id && account.outlookSubscription.state?.state === 'created';
        },
        'the change subscription to be created',
        60000
    );

    await imapkit.deliver(user, 'INBOX', 'From: sender@example.com\r\nTo: user1@example.com\r\nSubject: Through Microsoft Graph\r\n\r\nHello over REST\r\n');
    // the recovery pass is off: only the notification can bring the message in, and it does so at once
    const arrived = await webhooks.waitFor('messageNew', 'graph-notify', hook => hook.data?.subject === 'Through Microsoft Graph', 30000);

    const message = await instance.api('GET', `/v1/account/graph-notify/message/${encodeURIComponent(arrived.data.id)}?textType=*`);
    assert.equal(message.status, 200, JSON.stringify(message.body));
    assert.match(JSON.stringify(message.body), /Hello over REST/);
});

test('nothing left the machine', { skip }, () => {
    assert.deepEqual(instance.egress.refused, []);
});
