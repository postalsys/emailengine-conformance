// Open and click tracking end to end, ported from EmailEngine's tracking-e2e integration test, which sent through a live
// Ethereal account. ImapKit stands in for it, delivering the sent message back into the account's INBOX: the delivered
// HTML carries the open pixel and the rewritten link, both pointing at the instance's Service URL, the pixel answers
// with a GIF and fires trackOpen, the link redirects to the original target and fires trackClick, each with the
// visitor's address and user agent. Needs running workers.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { startWebhookReceiver, type WebhookReceiver } from '../src/fixtures/webhooks.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the workers';

const ACCOUNT = 'tracking';
const LANDING_URL = 'https://example.com/landing?campaign=conformance';
const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';

let imapkit: ImapKit;
let webhooks: WebhookReceiver;
let instance: Instance;

before(async () => {
    if (skip) {
        return;
    }
    imapkit = await startImapKit({ users: 1, userPattern: 'user{n}@example.com' });
    webhooks = await startWebhookReceiver();
    instance = await startInstance({
        settings: { webhooksEnabled: true, webhooks: webhooks.url, webhookEvents: ['*'] },
        env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate }
    });
    // the tracker URLs point at the Service URL: this instance
    assert.equal((await instance.api('POST', '/v1/settings', { serviceUrl: instance.baseUrl })).status, 200);
    const { user, password } = imapkit.user(1);
    const server = (port: number) => ({ host: imapkit.host, port, secure: false, auth: { user, pass: password } });
    const created = await instance.api('POST', '/v1/account', {
        account: ACCOUNT,
        name: 'Tracking',
        email: user,
        imap: server(imapkit.imapPort),
        smtp: server(imapkit.smtpPort)
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    await webhooks.waitFor('accountInitialized', ACCOUNT, undefined, 60000);
});

after(async () => {
    await Promise.allSettled([instance?.stop(), webhooks?.close(), imapkit?.stop()]);
});

const decode = (value: string) =>
    value
        .replace(/&amp;/g, '&')
        .replace(/&#x3D;/gi, '=')
        .replace(/&quot;/g, '"');

test('an opened and clicked tracked message fires trackOpen and trackClick', { skip, timeout: 180000 }, async () => {
    const subject = `Tracking ${Date.now()}`;
    const messageId = `<tracking-${Date.now()}@example.com>`;
    const queued = await instance.api('POST', `/v1/account/${ACCOUNT}/submit`, {
        to: [{ address: imapkit.user(1).user }],
        subject,
        text: 'Hello tracking',
        html: `<html><body><p>Hello tracking</p><a href="${LANDING_URL}">Click here</a></body></html>`,
        trackOpens: true,
        trackClicks: true,
        messageId
    });
    assert.equal(queued.status, 200, JSON.stringify(queued.body));

    const deadline = Date.now() + 90000;
    let found: { id: string } | undefined;
    while (!found) {
        assert.ok(Date.now() < deadline, 'the tracked message arrived');
        const listing = (await instance.api('GET', `/v1/account/${ACCOUNT}/messages?path=INBOX&pageSize=20`)).body as {
            messages?: { id: string; subject: string }[];
        };
        found = (listing.messages || []).find(message => message.subject === subject);
        if (!found) {
            await new Promise(resolve => setTimeout(resolve, 500));
        }
    }
    const html = ((await instance.api('GET', `/v1/account/${ACCOUNT}/message/${found.id}?textType=*`)).body as { text?: { html?: string } }).text?.html || '';
    const openMatch = /src="([^"]*\/open\.gif[^"]*)"/i.exec(html);
    const clickMatch = /href="([^"]*\/redirect\?[^"]*)"/i.exec(html);
    assert.ok(openMatch, 'the open pixel was injected');
    assert.ok(clickMatch, 'the link was rewritten');
    const openUrl = new URL(decode(openMatch[1]));
    const clickUrl = new URL(decode(clickMatch[1]));
    for (const [url, path] of [
        [openUrl, '/open.gif'],
        [clickUrl, '/redirect']
    ] as const) {
        assert.equal(url.origin, instance.baseUrl, `${path} points at the Service URL`);
        assert.equal(url.pathname, path);
        assert.ok(url.searchParams.get('data') && url.searchParams.get('sig'), `${path} carries data and sig`);
    }

    const open = await fetch(openUrl, { headers: { 'User-Agent': BROWSER_UA }, redirect: 'manual' });
    await open.arrayBuffer();
    assert.equal(open.status, 200);
    assert.match(open.headers.get('content-type') || '', /image\/gif/);
    const opened = await webhooks.waitFor('trackOpen', ACCOUNT, hook => hook.data?.messageId === messageId, 60000);
    assert.ok(opened.data.remoteAddress);
    assert.equal(opened.data.userAgent, BROWSER_UA);

    const click = await fetch(clickUrl, { headers: { 'User-Agent': BROWSER_UA }, redirect: 'manual' });
    await click.arrayBuffer();
    assert.equal(click.status, 302);
    assert.equal(click.headers.get('location'), LANDING_URL);
    const clicked = await webhooks.waitFor('trackClick', ACCOUNT, hook => hook.data?.messageId === messageId, 60000);
    assert.equal(clicked.data.url, LANDING_URL);
    assert.equal(clicked.data.userAgent, BROWSER_UA);
});

test('nothing left the machine', { skip }, () => {
    assert.deepEqual(instance.egress.refused, []);
});
