// The message and mailbox API of an IMAP account, ported from the IMAP part of EmailEngine's api-test integration test,
// which ran it against a live Ethereal account. ImapKit stands in for it, delivering what the account sends back into
// its own INBOX. In order: verifyAccount, registering the account, uploads that announce messageNew, listings and
// counters, message text, an attachment, message details plain and web-safe, the raw source, search, a flag change
// announced as messageUpdated, upload and submit by reference (a forward carrying the attachment), creating, renaming
// and unsubscribing a mailbox, and moving a message. The original's check that the stored credentials are encrypted
// read EmailEngine's Redis record and has no black-box form. Needs running workers.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { startWebhookReceiver, type WebhookReceiver } from '../src/fixtures/webhooks.ts';
import { waitUntil } from '../src/fixtures/poll.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the workers';

const ACCOUNT = 'imap-messages';
const SUBJECT = 'Test message \u{1F923}';
const TEXT = 'Hello world! \u{1F643}';
const HTML = '<b>Hello world! \u{1F643}</b>';
const GIF = 'R0lGODlhAQABAIAAAP///wAAACwAAAAAAQABAAACAkQBADs=';
const FOLDER = 'My Target Folder \u{1F607}';

// API answers and webhook payloads, read field by field by the assertions
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

let imapkit: ImapKit;
let webhooks: WebhookReceiver;
let instance: Instance;
let message2: Json;

before(async () => {
    if (skip) {
        return;
    }
    imapkit = await startImapKit({ users: 1, userPattern: 'user{n}@example.com' });
    webhooks = await startWebhookReceiver();
    instance = await startInstance({
        settings: { webhooksEnabled: true, webhooks: webhooks.url, webhookEvents: ['*'], notifyText: true },
        env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate }
    });
});

after(async () => {
    await Promise.allSettled([instance?.stop(), webhooks?.close(), imapkit?.stop()]);
});

const api = (method: string, path: string, body?: unknown) => instance.api(method, path, body) as Promise<{ status: number; body: Json }>;

const messageNew = (messageId: string) => webhooks.waitFor('messageNew', ACCOUNT, hook => hook.path === 'INBOX' && hook.data?.messageId === messageId, 60000);

test('verifyAccount checks both servers and lists the mailboxes', { skip }, async () => {
    const { imap, smtp } = imapkit.account(1);
    const res = await api('POST', '/v1/verifyAccount', { mailboxes: true, imap, smtp });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.imap.success, true);
    assert.equal(res.body.smtp.success, true);
    assert.ok(res.body.mailboxes.some((mailbox: Json) => mailbox.specialUse === '\\Inbox'));
});

test('a registered account connects, and starts with an empty Inbox', { skip, timeout: 90000 }, async () => {
    assert.equal((await api('GET', '/v1/accounts')).body.accounts.length, 0);
    const { email, imap, smtp } = imapkit.account(1);
    const res = await api('POST', '/v1/account', { account: ACCOUNT, name: 'Test User \u{1FAE5}', email, imap: { ...imap, resyncDelay: 60000 }, smtp });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.state, 'new');
    await webhooks.waitFor('accountInitialized', ACCOUNT, undefined, 60000);
    assert.equal((await api('GET', '/v1/accounts')).body.accounts.length, 1);
    assert.ok((await api('GET', `/v1/account/${ACCOUNT}/mailboxes`)).body.mailboxes.some((mailbox: Json) => mailbox.specialUse === '\\Inbox'));
    assert.equal((await api('GET', `/v1/account/${ACCOUNT}/messages?path=INBOX`)).body.total, 0);
});

test('uploaded messages are announced, listed and counted', { skip, timeout: 90000 }, async () => {
    const base = {
        path: 'Inbox',
        from: { name: 'Test Sender', address: 'test.sender@example.com' },
        to: [{ name: 'Test Received', address: 'test.received@example.com' }],
        subject: SUBJECT,
        text: TEXT,
        html: HTML
    };
    assert.equal((await api('POST', `/v1/account/${ACCOUNT}/message`, { ...base, flags: ['\\Seen'], messageId: '<test1@example.com>' })).status, 200);
    const second = await api('POST', `/v1/account/${ACCOUNT}/message`, {
        ...base,
        flags: [],
        messageId: '<test2@example.com>',
        attachments: [{ filename: 'transparent.gif', content: GIF, contentType: 'image/gif', contentDisposition: 'inline', encoding: 'base64' }]
    });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.ok(second.body.id);

    const first = await messageNew('<test1@example.com>');
    assert.equal(first.data.subject, SUBJECT);
    message2 = (await messageNew('<test2@example.com>')).data;

    const listing = await api('GET', `/v1/account/${ACCOUNT}/messages?path=INBOX`);
    assert.equal(listing.body.total, 2);
    assert.equal(listing.body.messages[0].messageId, '<test2@example.com>');
    const counted = await api('GET', `/v1/account/${ACCOUNT}/mailboxes?counters=true`);
    assert.ok(counted.body.mailboxes.some((mailbox: Json) => mailbox.specialUse === '\\Inbox' && mailbox.status.messages === 2 && mailbox.status.unseen === 1));
});

test('the text, an attachment, the details plain and web-safe, and the raw source', { skip }, async () => {
    assert.deepEqual((await api('GET', `/v1/account/${ACCOUNT}/text/${message2.text.id}?textType=*`)).body, { plain: TEXT, html: HTML, hasMore: false });

    const attachment = await fetch(`${instance.baseUrl}/v1/account/${ACCOUNT}/attachment/${message2.attachments[0].id}`, {
        headers: { Authorization: `Bearer ${instance.token}` }
    });
    assert.equal(attachment.status, 200);
    assert.equal(attachment.headers.get('content-type'), 'image/gif');
    assert.equal(attachment.headers.get('content-disposition'), `attachment; filename="transparent.gif"; filename*=utf-8''transparent.gif`);
    assert.equal(Buffer.from(await attachment.arrayBuffer()).toString('base64'), GIF);

    const details = (await api('GET', `/v1/account/${ACCOUNT}/message/${message2.id}?textType=*`)).body;
    assert.equal(details.id, message2.id);
    assert.equal(details.subject, SUBJECT);
    assert.equal(details.messageSpecialUse, '\\Inbox');
    assert.equal(details.text.plain, TEXT);
    assert.equal(details.text.html, HTML);
    assert.ok(!details.text.webSafe);

    const webSafe = (await api('GET', `/v1/account/${ACCOUNT}/message/${message2.id}?webSafeHtml=true`)).body;
    assert.equal(webSafe.text.plain, TEXT);
    assert.equal(webSafe.text.html, `<div style="overflow: auto; contain: paint;"><section>${HTML}</section></div>`);
    assert.equal(webSafe.text.webSafe, true);

    // Markdown is one rendering in place of the parts, made from the web-safe HTML
    const markdown = (await api('GET', `/v1/account/${ACCOUNT}/message/${message2.id}?textType=markdown`)).body;
    assert.equal(markdown.text.markdown, '**Hello world! \u{1F643}**');
    assert.equal(markdown.text.html, undefined);
    assert.equal(markdown.text.plain, undefined);
    assert.equal(markdown.text.removed, undefined);
    assert.deepEqual((await api('GET', `/v1/account/${ACCOUNT}/text/${message2.text.id}?textType=markdown`)).body, {
        markdown: '**Hello world! \u{1F643}**',
        hasMore: false
    });

    // newContentOnly says what it removed, here nothing, and is refused for the raw parts
    const trimmed = (await api('GET', `/v1/account/${ACCOUNT}/message/${message2.id}?textType=markdown&newContentOnly=true`)).body;
    assert.deepEqual(trimmed.text.removed, { quotes: false, signature: false });
    assert.equal((await api('GET', `/v1/account/${ACCOUNT}/message/${message2.id}?textType=*&newContentOnly=true`)).status, 400);

    const source = await fetch(`${instance.baseUrl}/v1/account/${ACCOUNT}/message/${message2.id}/source`, {
        headers: { Authorization: `Bearer ${instance.token}` }
    });
    assert.equal(source.status, 200);
    assert.equal(source.headers.get('content-type'), 'message/rfc822');
    assert.equal(source.headers.get('content-disposition'), 'attachment; filename=message.eml');
    assert.match(await source.text(), /^Message-ID:/im);
});

test('search finds the unseen message, and marking it seen is announced', { skip, timeout: 60000 }, async () => {
    const found = await api('POST', `/v1/account/${ACCOUNT}/search?path=INBOX`, { search: { unseen: true } });
    assert.equal(found.body.total, 1);
    assert.equal(found.body.messages[0].messageId, '<test2@example.com>');

    const updated = await api('PUT', `/v1/account/${ACCOUNT}/message/${message2.id}`, { flags: { add: ['\\Seen'] } });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.ok(updated.body.flags.add);
    const hook = await webhooks.waitFor('messageUpdated', ACCOUNT, entry => entry.path === 'INBOX' && entry.data?.id === message2.id, 60000);
    assert.deepEqual(hook.data.changes.flags.added, ['\\Seen']);
});

test('upload and submit by reference forward the message with its attachment', { skip, timeout: 90000 }, async () => {
    const forward = (messageId: string, referenceId: string) => ({
        reference: { message: message2.id, action: 'forward', inline: true, forwardAttachments: true, messageId: referenceId },
        to: [{ name: 'Test Received', address: imapkit.account(1).email }],
        text: 'Hallo hallo! \u{1F643}',
        html: '<b>Hallo hallo! \u{1F643}</b>',
        messageId
    });
    // the reference's Message-ID has to match the stored message
    assert.equal((await api('POST', `/v1/account/${ACCOUNT}/message`, { path: 'Inbox', ...forward('<test3@example.com>', '<invalid@value>') })).status, 404);
    const uploaded = await api('POST', `/v1/account/${ACCOUNT}/message`, { path: 'Inbox', ...forward('<test3@example.com>', '<test2@example.com>') });
    assert.equal(uploaded.status, 200, JSON.stringify(uploaded.body));
    const submitted = await api('POST', `/v1/account/${ACCOUNT}/submit`, forward('<test4@example.com>', '<test2@example.com>'));
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    assert.ok(submitted.body.messageId && submitted.body.queueId);

    for (const messageId of ['<test3@example.com>', '<test4@example.com>']) {
        const hook = await messageNew(messageId);
        assert.match(hook.data.text.plain, /Begin forwarded message/);
        assert.equal(hook.data.attachments[0].filename, 'transparent.gif');
        assert.equal(hook.data.subject, `Fwd: ${SUBJECT}`);
    }
});

test('a mailbox is created, renamed, unsubscribed, and takes a moved message', { skip, timeout: 90000 }, async () => {
    const created = await api('POST', `/v1/account/${ACCOUNT}/mailbox`, { path: [FOLDER] });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(created.body.path, FOLDER);
    assert.ok(created.body.created);
    await webhooks.waitFor('mailboxNew', ACCOUNT, hook => hook.path === FOLDER, 60000);

    const listed = async (path: string) => (await api('GET', `/v1/account/${ACCOUNT}/mailboxes`)).body.mailboxes.some((mailbox: Json) => mailbox.path === path);

    const renamed = await api('PUT', `/v1/account/${ACCOUNT}/mailbox`, { path: FOLDER, newPath: 'My Renamed Folder' });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
    assert.deepEqual([renamed.body.path, renamed.body.newPath, renamed.body.renamed], [FOLDER, 'My Renamed Folder', true]);
    assert.ok(await listed('My Renamed Folder'));

    const unsubscribed = await api('PUT', `/v1/account/${ACCOUNT}/mailbox`, { path: 'My Renamed Folder', subscribed: false });
    assert.deepEqual([unsubscribed.body.path, unsubscribed.body.subscribed], ['My Renamed Folder', false]);

    const both = await api('PUT', `/v1/account/${ACCOUNT}/mailbox`, { path: 'My Renamed Folder', newPath: 'My Final Folder', subscribed: true });
    assert.deepEqual([both.body.path, both.body.newPath, both.body.renamed, both.body.subscribed], ['My Renamed Folder', 'My Final Folder', true, true]);
    assert.ok(await listed('My Final Folder'));

    const refused = await api('PUT', `/v1/account/${ACCOUNT}/message/${message2.id}/move`, { path: 'No Such Folder' });
    assert.equal(refused.status, 404, `a move to a folder that does not exist: ${JSON.stringify(refused.body)}`);
    const moved = await api('PUT', `/v1/account/${ACCOUNT}/message/${message2.id}/move`, { path: 'My Final Folder' });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal(moved.body.path, 'My Final Folder');
    assert.equal(moved.body.uid, 1);
    const search = await waitUntil(
        async () => {
            const found = (await api('POST', `/v1/account/${ACCOUNT}/search?path=${encodeURIComponent('My Final Folder')}`, { search: { uid: '1' } })).body;
            return found.total === 1 && found;
        },
        'the moved message is found in its new folder',
        10000
    );
    assert.equal(search.total, 1);
    assert.equal(search.messages[0].messageId, '<test2@example.com>');
});

test('nothing left the machine', { skip }, () => {
    assert.deepEqual(instance.egress.refused, []);
});
