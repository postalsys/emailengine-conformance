// The MIME corpus (fixtures/mime) and what reading it back through EmailEngine gives, shared by the scenarios that
// parse it: mime-parsing records the golden, imap-responses reads the same corpus over unusual but valid IMAP output and
// has to get the same result.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

import type { Instance } from '../instance.ts';
import type { ImapKit } from './imapkit.ts';
import { listMessages, waitUntil } from './poll.ts';
import { goldenUrl } from '../goldens.ts';

// message details, read member by member
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any;

export const CORPUS = new URL('../../fixtures/mime/', import.meta.url);
export const MIME_GOLDEN = goldenUrl('mime-parsing.json');
export const CORPUS_FILES = readdirSync(CORPUS)
    .filter(name => name.endsWith('.eml'))
    .sort();

// members that only identify a message (or a part of one) to this instance
const VOLATILE = new Set(['id', 'emailId', 'threadId', 'uid', 'internalDate', 'encodedSize', 'bounceMessage', 'complaintMessage', 'attachment']);

export const readSample = (name: string) => readFileSync(new URL(name, CORPUS));

/** A message object without its instance identifiers, the HTML whitespace-normalized */
export function stable(value: Json): Json {
    if (Array.isArray(value)) {
        return value.map(stable);
    }
    if (value && typeof value === 'object') {
        return Object.fromEntries(
            Object.entries(value)
                .filter(([key]) => !VOLATILE.has(key))
                .map(([key, entry]) => [
                    key,
                    key === 'html' && typeof entry === 'string' ? entry.replace(/>\s+</g, '><').replace(/\s+/g, ' ').trim() : stable(entry)
                ])
        );
    }
    return value;
}

/** Delivers the whole corpus to INBOX in file order, at a fixed arrival time (a message without a Date is dated by it) */
export async function deliverCorpus(imapkit: ImapKit, user: string): Promise<void> {
    for (const name of CORPUS_FILES) {
        await imapkit.deliver(user, 'INBOX', readSample(name), [], '01-Dec-2026 09:00:00 +0000');
    }
}

/** Reads every corpus message back from an account that synced the corpus, with its web-safe HTML when it has HTML */
export async function readCorpus(instance: Instance, account: string): Promise<Record<string, Json>> {
    const listed = await waitUntil(async () => {
        const messages = (await listMessages(instance, account, 'INBOX')) as (Json & { uid: number })[];
        return messages.length === CORPUS_FILES.length && messages;
    }, `all ${CORPUS_FILES.length} messages are listed`);
    const byUid = [...listed].sort((a, b) => a.uid - b.uid);

    const parsed: Record<string, Json> = {};
    for (const [i, name] of CORPUS_FILES.entries()) {
        const id = encodeURIComponent(byUid[i].id);
        const res = await instance.api('GET', `/v1/account/${account}/message/${id}?textType=*&markAsSeen=false`);
        assert.equal(res.status, 200, `${name}: ${JSON.stringify(res.body)}`);
        parsed[name] = stable(res.body);
        // the HTML as EmailEngine serves it for display: scripts, handlers and unsafe URLs gone, quoted history folded
        if ((res.body as { text?: { html?: string } }).text?.html) {
            const safe = await instance.api('GET', `/v1/account/${account}/message/${id}?webSafeHtml=true&markAsSeen=false`);
            assert.equal(safe.status, 200, `${name} web-safe: ${JSON.stringify(safe.body)}`);
            parsed[name].webSafeHtml = stable({ html: (safe.body as { text: { html: string } }).text.html }).html;
        }
    }
    return parsed;
}

/** The messages whose parsed form differs from the golden, each with both forms */
export function corpusDifferences(golden: Record<string, Json>, parsed: Record<string, Json>): string[] {
    return [...new Set([...Object.keys(golden), ...Object.keys(parsed)])]
        .filter(name => JSON.stringify(golden[name]) !== JSON.stringify(parsed[name]))
        .map(name => `${name}:\n      golden ${JSON.stringify(golden[name])}\n      parsed ${JSON.stringify(parsed[name])}`);
}
