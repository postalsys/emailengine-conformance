// IMAP response parsing: the MIME corpus read over IMAP output that is valid but harder to parse than what ImapKit
// sends by default, through ImapKit script rules, and compared with the same golden mime-parsing records
// (goldens/mime-parsing.json). What a message parses to must not depend on how the server chose to write it:
//
// - literals: every string the grammar allows (in ENVELOPE, BODYSTRUCTURE, LIST, the header fields) as a literal,
//   which several servers do for any string with special characters
// - chunked: the FETCH responses written seven octets at a time, so lines and literals arrive split at any point
//
// Each variant is a fresh ImapKit and instance; rules are added for the account's user before the account connects.
// Needs running workers.

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { waitForAccountState } from '../src/fixtures/poll.ts';
import { corpusDifferences, deliverCorpus, MIME_GOLDEN, readCorpus } from '../src/fixtures/mime-corpus.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the workers';

const ACCOUNT = 'imap-responses';
const VARIANTS: Record<string, Record<string, unknown>[]> = {
    literals: [{ on: 'response', untagged: true, literals: true }],
    chunked: [{ on: 'response', command: ['FETCH', 'UID FETCH'], untagged: true, chunk: 7, chunkDelay: 'tick' }]
};

const running: { imapkit?: ImapKit; instance?: Instance }[] = [];

after(async () => {
    await Promise.allSettled(running.flatMap(({ imapkit, instance }) => [instance?.stop(), imapkit?.stop()]));
});

for (const [variant, rules] of Object.entries(VARIANTS)) {
    test(`the corpus parses the same over ${variant} responses`, { skip, timeout: 180000 }, async () => {
        const imapkit = await startImapKit({ users: 1, userPattern: 'user{n}@example.com' });
        running.push({ imapkit });
        const { email } = imapkit.account(1);
        await deliverCorpus(imapkit, email);
        const added = (await imapkit.rest(
            'POST',
            '/v1/script/rules',
            rules.map(rule => ({ ...rule, user: email }))
        )) as { id: number }[];

        const instance = await startInstance({ env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate } });
        running.push({ instance });
        const created = await instance.api('POST', '/v1/account', { account: ACCOUNT, name: 'IMAP responses', ...imapkit.account(1) });
        assert.equal(created.status, 200, JSON.stringify(created.body));
        await waitForAccountState(instance, ACCOUNT);

        const differences = corpusDifferences(JSON.parse(readFileSync(MIME_GOLDEN, 'utf8')), await readCorpus(instance, ACCOUNT));
        assert.deepEqual(differences, [], `messages that parse differently over ${variant} responses:\n  ${differences.join('\n  ')}`);

        // the rules were in force: they shaped responses of this session
        const rulesNow = (await imapkit.rest('GET', '/v1/script/rules')) as { id: number; hits: number }[];
        for (const { id } of added) {
            assert.ok((rulesNow.find(rule => rule.id === id)?.hits ?? 0) > 0, `the ${variant} rule shaped some responses`);
        }

        await instance.stop();
        await imapkit.stop();
    });
}
