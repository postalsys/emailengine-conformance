// The message browser's reading and writing in a browser, ported from EmailEngine's pages-message-browser e2e spec,
// which used a live Ethereal account. ImapKit stands in for it, delivering what the account sends back into its own
// inbox. Rewritten on roles and accessible names: a ?message= link opens a message and the address bar follows the
// reader; reply quotes and threads under the original, which then carries the Replied marker; reply-all sends to the
// recipients left in the form; a reply saved as a draft keeps its thread; forward carries the attachments; a new message
// takes several recipients, Cc and an uploaded file and refuses an address that is not one; closing an unsaved message
// asks first; delete says where the message goes. Needs running workers and an admin login.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import type { Page } from 'playwright';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { adminLogin, dialogOpened, openAdminBrowser, type AdminBrowser } from '../src/fixtures/browser.ts';
import { waitForAccountState, waitForMessage, waitUntil } from '../src/fixtures/poll.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the workers';

const ACCOUNT = 'ui-browser';
const ADMIN_PASSWORD = crypto.randomBytes(12).toString('hex');
const OTHER = 'other@example.com';
const COPIED = 'copied@example.com';
const SUBJECT = 'Browser seed';

// message details, read member by member
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

let imapkit: ImapKit;
let instance: Instance;
let browser: AdminBrowser;
let page: Page;
let seed: Json;

before(async () => {
    if (skip) {
        return;
    }
    imapkit = await startImapKit({
        users: 1,
        userPattern: 'user{n}@example.com',
        options: {
            storage: {
                INBOX: {},
                '': { folders: { Drafts: { 'special-use': '\\Drafts' }, Sent: { 'special-use': '\\Sent' }, Trash: { 'special-use': '\\Trash' } } }
            }
        }
    });
    instance = await startInstance({ env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate } });
    const created = await instance.api('POST', '/v1/account', { account: ACCOUNT, name: 'Browser', ...imapkit.account(1) });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    await waitForAccountState(instance, ACCOUNT);
    const set = await instance.cli(['password', '--password', ADMIN_PASSWORD]);
    assert.equal(set.status, 0, set.stderr || set.stdout);

    const sent = await instance.api('POST', `/v1/account/${ACCOUNT}/submit`, {
        to: [{ address: imapkit.account(1).email }, { address: OTHER }],
        cc: [{ address: COPIED }],
        subject: SUBJECT,
        text: 'The seed message body.',
        attachments: [{ filename: 'seed.txt', content: Buffer.from('seed attachment').toString('base64'), contentType: 'text/plain' }]
    });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    seed = await details(SUBJECT);

    browser = await openAdminBrowser(instance.baseUrl);
    page = await browser.page();
    await adminLogin(page, ADMIN_PASSWORD);
});

after(async () => {
    await browser?.close();
    await Promise.allSettled([instance?.stop(), imapkit?.stop()]);
});

/** The details of the first message with the subject in a folder, once it is there */
async function details(subject: string, path = 'INBOX'): Promise<Json> {
    const found = await waitForMessage(instance, ACCOUNT, path, message => message.subject === subject, 90000);
    return (await instance.api('GET', `/v1/account/${ACCOUNT}/message/${encodeURIComponent(found.id)}?textType=plain`)).body;
}

const openSeed = () => page.goto(`/admin/accounts/${ACCOUNT}/browse?message=${encodeURIComponent(seed.id)}`, { waitUntil: 'load' });
const compose = () => page.getByRole('dialog').filter({ has: page.getByRole('button', { name: 'Send' }) });
const field = (name: string) => compose().getByRole('textbox', { name, exact: true });
const queued = () => page.getByText('Message queued for delivery.').waitFor();

test('a ?message= link opens the message, and the address bar follows the reader', { skip, timeout: 60000 }, async () => {
    await openSeed();
    await page.getByRole('heading', { name: SUBJECT }).waitFor();
    await page.getByRole('button', { name: 'Download seed.txt' }).waitFor();
    await page.getByRole('button', { name: 'Drafts', exact: true }).click();
    await page.waitForURL(url => !url.searchParams.has('message'));
    await page.getByRole('button', { name: 'Inbox', exact: true }).click();
    await page.getByRole('button', { name: new RegExp(SUBJECT) }).click();
    await page.waitForURL(url => url.searchParams.get('message') === seed.id);
    assert.deepEqual(browser.takeErrors(), []);
});

test('reply quotes the original, threads under it, and marks it Replied', { skip, timeout: 120000 }, async () => {
    await openSeed();
    await page.getByRole('button', { name: 'Reply', exact: true }).click();
    await compose().getByRole('heading', { name: 'Reply' }).waitFor();
    assert.equal(await field('Subject').inputValue(), `Re: ${SUBJECT}`);
    assert.equal(await field('To').inputValue(), OTHER, 'the reply goes to the other recipient, not back to the account');
    assert.equal(await compose().getByRole('button', { name: 'Show quoted text' }).isVisible(), true, 'the quote is folded');
    await field('Message').fill('A reply to the seed');
    await compose().getByRole('button', { name: 'Send' }).click();
    await queued();
    await compose().waitFor({ state: 'hidden' });

    const reply = await details(`Re: ${SUBJECT}`);
    assert.equal(reply.inReplyTo, seed.messageId);
    assert.deepEqual(
        reply.to.map((entry: Json) => entry.address),
        [OTHER]
    );
    assert.match(reply.text.plain, /A reply to the seed/);
    assert.match(reply.text.plain, /The seed message body\./, 'the original is quoted');

    // the original is marked once the reply went out
    await waitUntil(
        async () => ((await instance.api('GET', `/v1/account/${ACCOUNT}/message/${encodeURIComponent(seed.id)}`)).body as Json).flags?.includes('\\Answered'),
        'the original carries \\Answered',
        60000
    );
    await openSeed();
    await page.getByRole('main').getByText('Replied', { exact: true }).first().waitFor();
    assert.deepEqual(browser.takeErrors(), []);
});

test('reply-all sends to the recipients left in the form, and a reply draft keeps its thread', { skip, timeout: 120000 }, async () => {
    await openSeed();
    await page.getByRole('button', { name: 'Reply all' }).click();
    await compose().getByRole('heading', { name: 'Reply all' }).waitFor();
    assert.equal(await field('To').inputValue(), OTHER);
    assert.equal(await field('Cc').inputValue(), COPIED, 'the copy recipient is offered');
    await field('Cc').fill('');
    await field('Subject').fill(`Re: ${SUBJECT} (all)`);
    await field('Message').fill('To everyone left.');
    await compose().getByRole('button', { name: 'Send' }).click();
    await queued();
    const replyAll = await details(`Re: ${SUBJECT} (all)`);
    assert.equal(replyAll.inReplyTo, seed.messageId);
    assert.deepEqual(
        replyAll.to.map((entry: Json) => entry.address),
        [OTHER]
    );
    assert.deepEqual(replyAll.cc || [], [], 'the copy recipient removed in the form is not copied');

    await openSeed();
    await page.getByRole('button', { name: 'Reply', exact: true }).click();
    await field('Subject').fill(`Re: ${SUBJECT} (draft)`);
    await field('Message').fill('Not sent yet.');
    await compose().getByRole('button', { name: 'Save draft' }).click();
    await page.getByText('Draft saved.').waitFor();
    const draft = await details(`Re: ${SUBJECT} (draft)`, 'Drafts');
    assert.equal(draft.inReplyTo, seed.messageId);
    assert.match(draft.text.plain, /Not sent yet\./);
    assert.deepEqual(browser.takeErrors(), []);
});

test('forward carries the original attachments', { skip, timeout: 120000 }, async () => {
    await openSeed();
    await page.getByRole('button', { name: 'Forward' }).click();
    await compose().getByRole('heading', { name: 'Forward' }).waitFor();
    assert.equal(await field('Subject').inputValue(), `Fwd: ${SUBJECT}`);
    assert.equal(await field('To').inputValue(), '');
    await compose().getByText('seed.txt').waitFor();
    await field('To').fill('forward@example.com');
    await compose().getByRole('button', { name: 'Send' }).click();
    await queued();
    const forwarded = await details(`Fwd: ${SUBJECT}`);
    assert.ok((forwarded.attachments || []).some((attachment: Json) => attachment.filename === 'seed.txt'));
    assert.match(forwarded.text.plain, /The seed message body\./);
    assert.deepEqual(browser.takeErrors(), []);
});

test('a new message refuses a non-address, then takes several recipients, Cc and an uploaded file', { skip, timeout: 120000 }, async () => {
    await page.goto(`/admin/accounts/${ACCOUNT}/browse`, { waitUntil: 'load' });
    await page.getByRole('button', { name: 'Compose' }).click();
    await compose().getByRole('heading', { name: 'New message' }).waitFor();
    assert.equal(await field('Cc').isVisible(), false, 'Cc waits behind its button');

    await field('To').fill('just a name');
    await field('Message').fill('Hello there.');
    await compose().getByRole('button', { name: 'Send' }).click();
    await compose().getByText('Not a valid email address: just a name').waitFor();
    assert.equal(await field('To').getAttribute('aria-invalid'), 'true', 'the field is marked invalid');

    await field('To').fill('"Doe, Jane" <jane@example.com>, second@example.com');
    await compose().getByRole('button', { name: 'Cc / Bcc' }).click();
    await field('Cc').fill('cc@example.com');
    await field('Subject').fill('Composed in the browser');
    // attachments go through the file chooser the Attach files button opens
    for (const name of ['notes.txt', 'dropped.txt']) {
        const chooser = page.waitForEvent('filechooser');
        await compose().getByRole('button', { name: 'Attach files' }).click();
        await (await chooser).setFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(`content of ${name}`) });
        await compose().getByText(name).waitFor();
    }
    await compose()
        .getByRole('button', { name: /Remove dropped\.txt/ })
        .click();
    await compose().getByText('dropped.txt').waitFor({ state: 'hidden' });
    await compose().getByRole('button', { name: 'Send' }).click();
    await queued();

    const composed = await details('Composed in the browser');
    assert.deepEqual(
        composed.to.map(({ name, address }: Json) => ({ name: name || '', address })),
        [
            { name: 'Doe, Jane', address: 'jane@example.com' },
            { name: '', address: 'second@example.com' }
        ]
    );
    assert.deepEqual(
        composed.cc.map((entry: Json) => entry.address),
        ['cc@example.com']
    );
    assert.deepEqual(
        composed.attachments.map((attachment: Json) => attachment.filename),
        ['notes.txt']
    );
    assert.deepEqual(browser.takeErrors(), []);
});

test('closing an unsaved message asks first, and a dismissed question keeps it', { skip, timeout: 60000 }, async () => {
    // the size the original spec checks the question at: a dialog the compose panel does not cover
    await page.setViewportSize({ width: 1024, height: 768 });
    await openSeed();
    await page.getByRole('button', { name: 'Reply', exact: true }).click();
    await field('Message').fill('Not finished.');
    await compose().getByRole('button', { name: 'Close' }).click();
    const question = page.getByRole('dialog', { name: 'Unsaved message' });
    await dialogOpened(question);
    // dismissed: the message stays
    await question.getByRole('button', { name: 'Close' }).click();
    await question.waitFor({ state: 'hidden' });
    assert.equal(await field('Message').textContent(), 'Not finished.');
    // confirmed: it goes
    await compose().getByRole('button', { name: 'Close' }).click();
    await dialogOpened(question);
    await question.getByRole('button', { name: 'Discard' }).click();
    await compose().waitFor({ state: 'hidden' });
    await page.setViewportSize({ width: 1280, height: 720 });
    assert.deepEqual(browser.takeErrors(), []);
});

test('delete asks, says where the message goes, and confirms it went', { skip, timeout: 60000 }, async () => {
    const composed = await waitForMessage(instance, ACCOUNT, 'INBOX', message => message.subject === 'Composed in the browser');
    await page.goto(`/admin/accounts/${ACCOUNT}/browse?message=${encodeURIComponent(composed.id)}`, { waitUntil: 'load' });
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    const question = page.getByRole('dialog').filter({ hasText: 'Delete this message?' });
    await dialogOpened(question);
    await question.getByRole('button', { name: 'Delete', exact: true }).click();
    await page.getByText('Message moved to Trash.').waitFor();
    await page.getByRole('button', { name: /Composed in the browser/ }).waitFor({ state: 'hidden' });
    assert.deepEqual(browser.takeErrors(), []);
});
