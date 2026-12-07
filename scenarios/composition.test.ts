// Message composition: what POST /v1/account/{account}/submit builds from a payload. Each case of the corpus is
// composed with dryRun, which returns the message instead of sending it, parsed, and compared with
// goldens/composition.json (recorded from a Node build with UPDATE_GOLDENS=1).
//
// Comparison rule, semantic: the addressing headers, the custom headers the payload asked for, the sequence of MIME
// part content types, the text, the HTML (whitespace-normalized) and every attachment's name, type, disposition,
// content id, size and checksum. Generated values (boundaries, the Date, a generated Message-ID, encodings chosen per
// part) are not compared, as two composers may pick them differently and a recipient cannot tell. Needs running
// workers.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

import { simpleParser, type AddressObject } from 'mailparser';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { waitForAccountState, waitForMessage } from '../src/fixtures/poll.ts';
import { goldenUrl } from '../src/goldens.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the workers';

const ACCOUNT = 'composition';
const GOLDEN_URL = goldenUrl('composition.json');
const GIF = 'R0lGODlhAQABAIAAAP///wAAACwAAAAAAQABAAACAkQBADs=';

const CASES: Record<string, Record<string, unknown>> = {
    'text only': { subject: 'Text only', text: 'Plain body\nsecond line' },
    'html only, text generated': { subject: 'HTML only', html: '<h1>Title</h1><p>Body with <a href="https://example.com/">a link</a></p>' },
    'text and html': { subject: 'Both', text: 'Plain version', html: '<p>HTML version</p>' },
    'unicode names and subject': {
        from: { name: 'Jörg Müller, Ltd.', address: 'user1@example.com' },
        to: [{ name: 'Zoë 李', address: 'zoe@example.com' }],
        subject: 'Grüße ☕ 你好',
        text: 'Ünïcödé body'
    },
    'copies, reply-to and custom headers': {
        to: [{ address: 'to@example.com' }],
        cc: [{ name: 'Copy', address: 'cc@example.com' }],
        bcc: [{ address: 'hidden@example.com' }],
        replyTo: [{ name: 'Replies', address: 'replies@example.com' }],
        subject: 'Addressing',
        text: 'See headers',
        messageId: '<composition-addressing@example.com>',
        headers: { 'X-Campaign': 'winter-2026', 'X-Priority': '1' }
    },
    'attachments, inline image and text file': {
        subject: 'Attachments',
        html: '<p>Logo: <img src="cid:logo@example.com"></p>',
        attachments: [
            { filename: 'logo.gif', content: GIF, encoding: 'base64', contentType: 'image/gif', cid: 'logo@example.com' },
            { filename: 'report.pdf', content: 'JVBERi0xLjQK', encoding: 'base64', contentType: 'application/pdf' },
            { filename: 'notes – draft.txt', content: Buffer.from('Some notes\n').toString('base64'), encoding: 'base64', contentType: 'text/plain' }
        ]
    },
    'preview text': { subject: 'Preview', previewText: 'Shown in the list view', html: '<p>Body</p>' }
};

let imapkit: ImapKit;
let instance: Instance;

before(async () => {
    if (skip) {
        return;
    }
    imapkit = await startImapKit({ users: 1, userPattern: 'user{n}@example.com' });
    // the quote line of a reply prints the original's date in the server's time zone
    instance = await startInstance({ env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate, TZ: 'UTC' } });
    const created = await instance.api('POST', '/v1/account', { account: ACCOUNT, name: 'Composition', ...imapkit.account(1) });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    await waitForAccountState(instance, ACCOUNT);
});

after(async () => {
    await Promise.allSettled([instance?.stop(), imapkit?.stop()]);
});

const addresses = (value: AddressObject | AddressObject[] | undefined) =>
    (Array.isArray(value) ? value : value ? [value] : []).flatMap(entry => entry.value.map(({ name, address }) => ({ name, address })));

const normalize = (value: string | false | undefined) => (value || '').replace(/>\s+</g, '><').replace(/\s+/g, ' ').trim();

/** What a recipient sees of a composed message */
async function semantic(raw: Buffer, payload: Record<string, unknown>) {
    const parsed = await simpleParser(raw);
    // read from the raw header block: a parser normalizes some (X-Priority becomes a priority value); a header the
    // payload asked for and the message lacks is recorded as null, not left out
    const head = raw
        .toString('utf8')
        .split(/\r?\n\r?\n/)[0]
        .replace(/\r?\n[ \t]+/g, ' ');
    const custom = Object.keys((payload.headers as Record<string, string>) || {}).map(name => [
        name,
        new RegExp(`^${name}:[ \\t]*(.*)$`, 'im').exec(head)?.[1].trim() ?? null
    ]);
    return {
        from: addresses(parsed.from),
        to: addresses(parsed.to),
        cc: addresses(parsed.cc),
        bcc: addresses(parsed.bcc),
        replyTo: addresses(parsed.replyTo),
        subject: parsed.subject,
        // a Message-ID the payload set is part of the contract, a generated one is not
        messageId: payload.messageId ? parsed.messageId : parsed.messageId ? 'generated' : null,
        inReplyTo: parsed.inReplyTo || null,
        references: parsed.references || null,
        headers: Object.fromEntries(custom),
        parts: [...raw.toString('latin1').matchAll(/^Content-Type:\s*([^;\r\n]+)/gim)].map(match => match[1].trim().toLowerCase()),
        text: normalize(parsed.text),
        html: normalize(parsed.html),
        attachments: parsed.attachments.map(attachment => ({
            filename: attachment.filename || null,
            contentType: attachment.contentType,
            contentDisposition: attachment.contentDisposition,
            cid: attachment.cid || null,
            size: attachment.size,
            checksum: attachment.checksum
        }))
    };
}

async function compose(payload: Record<string, unknown>) {
    const res = await instance.api('POST', `/v1/account/${ACCOUNT}/submit`, { to: [{ address: 'rcpt@example.com' }], ...payload, dryRun: true });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const preview = (res.body as { preview?: string }).preview;
    assert.ok(preview, 'dryRun returns the composed message');
    return semantic(Buffer.from(preview, 'base64'), payload);
}

test('every case of the corpus composes as the golden records', { skip, timeout: 120000 }, async () => {
    const composed: Record<string, unknown> = {};
    for (const [name, payload] of Object.entries(CASES)) {
        composed[name] = await compose(payload);
    }

    // a reply to a stored message takes its subject, threading headers and recipient from it
    const { email } = imapkit.account(1);
    await imapkit.deliver(
        email,
        'INBOX',
        'From: Original Sender <original@example.com>\r\nTo: ' +
            email +
            '\r\nSubject: Question\r\nDate: Mon, 7 Dec 2026 09:00:00 +0000\r\nMessage-ID: <original@example.com>\r\nReferences: <earlier@example.com>\r\n\r\nWhat do you think?\r\n'
    );
    const original = await waitForMessage(instance, ACCOUNT, 'INBOX', message => message.messageId === '<original@example.com>');
    const reply = { reference: { message: original.id, action: 'reply', inline: true }, text: 'I think yes.', html: '<p>I think yes.</p>' };
    const res = await instance.api('POST', `/v1/account/${ACCOUNT}/submit`, { ...reply, dryRun: true });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    composed['a reply quoting a stored message'] = await semantic(Buffer.from((res.body as { preview: string }).preview, 'base64'), reply);

    if (process.env.UPDATE_GOLDENS === '1') {
        writeFileSync(GOLDEN_URL, JSON.stringify(composed, null, 4) + '\n');
        return;
    }
    assert.ok(existsSync(GOLDEN_URL), 'goldens/composition.json exists (record it with UPDATE_GOLDENS=1)');
    const golden = JSON.parse(readFileSync(GOLDEN_URL, 'utf8')) as Record<string, unknown>;
    const differences = [...new Set([...Object.keys(golden), ...Object.keys(composed)])]
        .filter(name => JSON.stringify(golden[name]) !== JSON.stringify(composed[name]))
        .map(name => `${name}:\n      golden   ${JSON.stringify(golden[name])}\n      composed ${JSON.stringify(composed[name])}`);
    assert.deepEqual(differences, [], `cases that compose differently:\n  ${differences.join('\n  ')}`);
});
