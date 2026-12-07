// Unsubscribe and resubscribe, ported from EmailEngine's unsubscribe-events integration test: the RFC 8058 one-click
// POST and the hosted unsubscribe page each put the recipient on the list's suppression list and send
// listUnsubscribe, and subscribing again on the page clears the entry and sends listSubscribe. The links are signed
// the way EmailEngine signs them (scenarios/http-endpoints covers the signature itself). The original only hoped for
// the webhook, since it shared one notify worker with every other file; here the instance is the scenario's own, so
// the webhook is required. Needs running workers for the webhooks, so a run without a license skips it.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startWebhookReceiver, type WebhookReceiver } from '../src/fixtures/webhooks.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the webhook worker';

const SERVICE_SECRET = crypto.randomBytes(16).toString('hex');
const ACCOUNT = 'unsub-events';
const RECIPIENT = 'unsub-rcpt@example.com';
const MESSAGE_ID = '<unsub-events@example.com>';

let webhooks: WebhookReceiver;
let instance: Instance;

before(async () => {
    if (skip) {
        return;
    }
    webhooks = await startWebhookReceiver();
    instance = await startInstance({
        settings: { serviceSecret: SERVICE_SECRET, webhooksEnabled: true, webhooks: webhooks.url, webhookEvents: ['*'] }
    });
    // the routes only need the account to exist; its servers are never reached
    const unreachable = { host: '127.0.0.1', port: 1, secure: false, auth: { user: 'unsub@example.com', pass: 'secret' } };
    const created = await instance.api('POST', '/v1/account', {
        account: ACCOUNT,
        name: 'Unsub Events',
        email: 'unsub@example.com',
        imap: unreachable,
        smtp: unreachable
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
});

after(async () => {
    await Promise.allSettled([instance?.stop(), webhooks?.close()]);
});

function signed(list: string): URLSearchParams {
    const data = Buffer.from(JSON.stringify({ act: 'unsub', acc: ACCOUNT, list, rcpt: RECIPIENT, msg: MESSAGE_ID }));
    const key = crypto.createHmac('sha256', SERVICE_SECRET).update('emailengine:signing:unsubscribe:v1').digest();
    return new URLSearchParams({ data: data.toString('base64url'), sig: crypto.createHmac('sha256', key).update(data).digest('base64url') });
}

const entryOf = async (list: string): Promise<{ recipient: string; source: string } | null> => {
    const res = await instance.api('GET', `/v1/blocklist/${list}`);
    if (res.status === 404) {
        return null;
    }
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return ((res.body as { addresses?: { recipient: string; source: string }[] }).addresses || []).find(entry => entry.recipient === RECIPIENT) || null;
};

/** The hosted page and its crumb, then a form POST with the crumb cookie, as a browser sends it */
async function submitPage(list: string, action: 'unsubscribe' | 'subscribe'): Promise<string> {
    const params = signed(list);
    const page = await fetch(`${instance.baseUrl}/unsubscribe?${params}`);
    assert.equal(page.status, 200);
    const crumb = /name="crumb"[^>]*value="([^"]+)"/.exec(await page.text())?.[1];
    assert.ok(crumb, 'the page carries a crumb');
    const cookie = page.headers
        .getSetCookie()
        .map(value => value.split(';')[0])
        .join('; ');
    const res = await fetch(`${instance.baseUrl}/unsubscribe/address`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
        body: new URLSearchParams({ action, data: params.get('data') as string, sig: params.get('sig') as string, crumb })
    });
    assert.equal(res.status, 200);
    return res.text();
}

const listEvent = (event: string, list: string) => webhooks.waitFor(event, ACCOUNT, hook => hook.data?.listId === list, 30000);

test('a one-click unsubscribe suppresses the recipient and sends listUnsubscribe', { skip, timeout: 60000 }, async () => {
    const list = 'list-one-click';
    const res = await fetch(`${instance.baseUrl}/unsubscribe?${signed(list)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ 'List-Unsubscribe': 'One-Click' })
    });
    assert.equal(await res.text(), 'ok');
    assert.equal((await entryOf(list))?.source, 'one-click');
    assert.equal((await listEvent('listUnsubscribe', list)).data.recipient, RECIPIENT);
});

test('the hosted page unsubscribes, and subscribes again', { skip, timeout: 90000 }, async () => {
    const list = 'list-form';
    assert.match(await submitPage(list, 'unsubscribe'), /You have been unsubscribed\./);
    assert.equal((await entryOf(list))?.source, 'form');
    assert.equal((await listEvent('listUnsubscribe', list)).data.recipient, RECIPIENT);

    const resumed = await submitPage(list, 'subscribe');
    assert.match(resumed, /Subscription resumed/);
    assert.match(resumed, /You have subscribed again with/);
    assert.equal(await entryOf(list), null, 'the entry is gone');
    assert.equal((await listEvent('listSubscribe', list)).data.recipient, RECIPIENT);
});
