// The at-rest readers against the vectors a build wrote and the RFC 6238 test values
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { decryptValue, totpCode } from '../src/fixtures/at-rest.ts';

const vectors = JSON.parse(readFileSync(new URL('../fixtures/vectors.json', import.meta.url), 'utf8'));

test('both encryption schemes decrypt to the JSON the build stored', async () => {
    for (const scheme of ['wd01', 'wd02']) {
        assert.equal(JSON.parse(await decryptValue(vectors.encrypted[scheme], vectors.secret)), vectors.encrypted.plaintext, scheme);
    }
});

test('a wrong secret is refused, and a value in no scheme comes back as it is', async () => {
    // wd01: scrypt is the cheaper derivation, and the scheme does not change what a wrong key does
    await assert.rejects(decryptValue(vectors.encrypted.wd01, 'not-the-secret'));
    assert.equal(await decryptValue('"plain"', vectors.secret), '"plain"');
});

test('TOTP codes match RFC 6238 for SHA-1', () => {
    const seed = '12345678901234567890';
    assert.equal(totpCode(seed, 59000), '287082');
    assert.equal(totpCode(seed, 1111111109000), '081804');
    assert.equal(totpCode(seed, 20000000000000), '353130');
});
