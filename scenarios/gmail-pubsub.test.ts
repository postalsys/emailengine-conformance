// Gmail push through Cloud Pub/Sub against ImapKit's emulators: a Pub/Sub app signs in with a service account key
// (the JWT bearer grant), EmailEngine sets up the topic, its IAM policy and the pull subscription, watches the Gmail
// account, and a message delivered to the account is announced from the Pub/Sub notification. Polling stays at its
// ten-minute default, so only the notification can bring the message in quickly. Needs running workers and an ImapKit
// with the Pub/Sub emulator.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { waitUntil } from '../src/fixtures/poll.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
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
    // Pub/Sub came with the Gmail emulator's release, with the cloud-platform scope
    return Object.hasOwn((probe as unknown as { oauth: { scopes: Record<string, string> } }).oauth.scopes, 'https://www.googleapis.com/auth/cloud-platform');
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

const SERVICE_EMAIL = 'emailengine@conformance-1.iam.gserviceaccount.com';
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });

let imapkit: ImapKit;
let webhooks: WebhookReceiver;
let instance: Instance;

/** The authorization code flow of a confidential client, the way EmailEngine's own consent redirect would run it */
async function refreshTokenFor(user: string): Promise<string> {
    const authorize = new URL('/o/oauth2/v2/auth', imapkit.oauthUrl!);
    authorize.search = new URLSearchParams({
        response_type: 'code',
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT,
        scope: `openid email offline_access ${GMAIL_SCOPE}`,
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
        users: 2,
        userPattern: 'user{n}@example.com',
        options: {
            storage: GMAIL_STORAGE,
            oauth: {
                google: true,
                consent: 'approve',
                clients: { [CLIENT_ID]: { secret: CLIENT_SECRET, redirectUris: [REDIRECT] } },
                serviceAccounts: { [SERVICE_EMAIL]: publicKey.export({ type: 'spki', format: 'pem' }) },
                pubsubPullWait: 2000
            }
        }
    });
    webhooks = await startWebhookReceiver();
    instance = await startInstance({
        settings: { webhooksEnabled: true, webhooks: webhooks.url, webhookEvents: ['*'] },
        env: { EENGINE_GOOGLE_API_URL: imapkit.oauthUrl! }
    });
});

after(async () => {
    await Promise.allSettled([instance?.stop(), webhooks?.close(), imapkit?.stop()]);
});

test('a Gmail API account with a Pub/Sub app announces a delivered message from the Pub/Sub notification', { skip, timeout: 240000 }, async () => {
    const pubsub = await instance.api('POST', '/v1/oauth2', {
        provider: 'gmailService',
        name: 'Pub/Sub emulator',
        baseScopes: 'pubsub',
        serviceClient: '100000000000000000001',
        serviceClientEmail: SERVICE_EMAIL,
        serviceKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
        googleProjectId: 'conformance-1',
        googleTopicName: 'ee-conformance-topic',
        googleSubscriptionName: 'ee-conformance-sub'
    });
    assert.equal(pubsub.status, 200, JSON.stringify(pubsub.body));
    const pubSubApp = (pubsub.body as { id: string }).id;

    // EmailEngine sets the topic and the pull subscription up in the background; a message published before the
    // subscription exists reaches no one (as on Pub/Sub), so the account is added once it does
    const deadline = Date.now() + 60000;
    while (!((await instance.api('GET', `/v1/oauth2/${pubSubApp}`)).body as { pubSubSubscription?: string }).pubSubSubscription) {
        assert.ok(Date.now() < deadline, 'the Pub/Sub subscription was not set up within 60 s');
        await new Promise(resolve => setTimeout(resolve, 250));
    }

    const app = await instance.api('POST', '/v1/oauth2', {
        pubSubApp,
        provider: 'gmail',
        name: 'Gmail emulator',
        baseScopes: 'api',
        // a Pub/Sub app delivers Gmail changes only to an app of its own project
        googleProjectId: 'conformance-1',
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        redirectUrl: REDIRECT
    });
    assert.equal(app.status, 200, JSON.stringify(app.body));
    const appId = (app.body as { id: string }).id;

    const { user } = imapkit.user(1);
    const created = await instance.api('POST', '/v1/account', {
        account: 'gmail-pubsub',
        name: 'Gmail API',
        email: user,
        oauth2: { provider: appId, auth: { user }, refreshToken: await refreshTokenFor(user) }
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    await webhooks.waitFor('accountInitialized', 'gmail-pubsub', undefined, 90000);
    // the account can be initialized before its Gmail watch is set up, and a message delivered before then publishes no
    // notification (polling would find it ten minutes later), so the delivery waits for the watch to be armed
    await waitUntil(
        async () => ((await instance.api('GET', '/v1/account/gmail-pubsub')).body as { gmailWatch?: { state?: string } }).gmailWatch?.state === 'active',
        'the Gmail watch is armed',
        60000
    );

    await imapkit.deliver(user, 'INBOX', 'From: sender@example.com\r\nTo: user1@example.com\r\nSubject: Through the Gmail API\r\n\r\nHello over REST\r\n');
    // the Pub/Sub path: polling would take ten minutes
    const arrived = await webhooks.waitFor('messageNew', 'gmail-pubsub', hook => hook.data?.subject === 'Through the Gmail API', 30000);

    const message = await instance.api('GET', `/v1/account/gmail-pubsub/message/${encodeURIComponent(arrived.data.id)}?textType=*`);
    assert.equal(message.status, 200, JSON.stringify(message.body));
    assert.match(JSON.stringify(message.body), /Hello over REST/);
});

test('nothing left the machine', { skip }, () => {
    assert.deepEqual(instance.egress.refused, []);
});
