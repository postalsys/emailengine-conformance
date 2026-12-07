// Writes fixtures/vectors.json: values a Node build of EmailEngine produced, each with what a build reading it must make
// of it (scenarios/encoding-vectors.test.ts). Run it against an EmailEngine checkout; the output is committed, and only
// regenerated when a format is added, never to make a build pass:
//
//   EE_SOURCE=/path/to/emailengine EE_SUT_REDIS=redis://127.0.0.1:6379/14 node scripts/generate-vectors.mjs
//
// - secrets (a JSON value, as a stored setting is) in the wd02 scheme (what every build since 2.82.0 writes), and in wd01 by v2.81.2's own lib/encrypt.js
//   (the scheme before FIPS mode, which a build must still read); taken from git, so the checkout needs its tags
// - tracking and unsubscribe links signed the current way (a key derived per purpose) and the legacy way (the raw
//   service secret, still found in mail sent before the purposes existed)
// - the prepared password and prepared token formats, from the checkout's own CLI
// The flush of EE_SUT_REDIS is the generator's own: it writes a password and a token there.

import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const source = process.env.EE_SOURCE;
const redisUrl = process.env.EE_SUT_REDIS;
if (!source || !redisUrl) {
    throw new Error('Set EE_SOURCE (an EmailEngine checkout with its tags) and EE_SUT_REDIS (a database the generator may write)');
}
// lib/tools.js opens EmailEngine's Redis connection as it loads: on the generator's database, never the default
process.env.EENGINE_REDIS = redisUrl;
process.env.EENGINE_SECRET = 'conformance-vector-secret';
const require = createRequire(join(source, 'package.json'));

const SECRET = 'conformance-vector-secret';
const SERVICE_SECRET = 'conformance-vector-service-secret';
const BASE_URL = 'http://127.0.0.1:3000';
// a URL, so it reads back through the webhooks setting it is stored as
const PLAINTEXT = 'https://example.com/conformance-vector';

// wd02: the current module
const current = require('./lib/encrypt.js');
// wd01: v2.81.2's module, the last release that wrote it
const oldDir = mkdtempSync(join(tmpdir(), 'ee-encrypt-'));
writeFileSync(join(oldDir, 'encrypt.cjs'), execFileSync('git', ['-C', source, 'show', 'v2.81.2:lib/encrypt.js']));
const old = createRequire(join(oldDir, 'x.cjs'))('./encrypt.cjs');

const tools = require('./lib/tools.js');
const legacySign = data => createHmac('sha256', SERVICE_SECRET).update(Buffer.from(data, 'base64url')).digest('base64url');

function link(path, payload, purpose) {
    const { data, signature } = tools.getSignedFormDataSync(SERVICE_SECRET, payload, true, purpose);
    const url = new URL(path, BASE_URL);
    url.searchParams.set('data', data);
    url.searchParams.set('sig', signature);
    const legacy = new URL(path, BASE_URL);
    legacy.searchParams.set('data', data);
    legacy.searchParams.set('sig', legacySign(data));
    return { current: url.pathname + url.search, legacy: legacy.pathname + legacy.search };
}

// the CLI's own output for the prepared formats
const cli = (...args) =>
    execFileSync(process.execPath, [join(source, 'bin/emailengine.js'), ...args], {
        env: { ...process.env, EENGINE_REDIS: redisUrl, EENGINE_SECRET: SECRET },
        encoding: 'utf8'
    }).trim();
const PASSWORD = 'conformance-vector-password';
const preparedPassword = cli('password', '--password', PASSWORD, '--hash');
const token = cli('tokens', 'issue', '--scope', '*', '--description', 'conformance vector');
const preparedToken = cli('tokens', 'export', '-t', token);

const vectors = {
    generatedBy: `EmailEngine ${require('./package.json').version}`,
    secret: SECRET,
    serviceSecret: SERVICE_SECRET,
    encrypted: {
        plaintext: PLAINTEXT,
        wd01: old.encrypt(JSON.stringify(PLAINTEXT), SECRET),
        wd02: current.encrypt(JSON.stringify(PLAINTEXT), SECRET)
    },
    links: {
        click: {
            target: 'https://example.com/conformance-target',
            ...link(
                '/redirect',
                { act: 'click', url: 'https://example.com/conformance-target', acc: 'vector-acct', msg: '<vector@example.com>' },
                tools.SIGNING_PURPOSE.TRACKING
            )
        },
        open: link('/open.gif', { act: 'open', acc: 'vector-acct', msg: '<vector@example.com>' }, tools.SIGNING_PURPOSE.TRACKING),
        unsubscribe: link(
            '/unsubscribe',
            { act: 'unsub', acc: 'vector-acct', list: 'vector-list', rcpt: 'vector@example.com' },
            tools.SIGNING_PURPOSE.UNSUBSCRIBE
        )
    },
    prepared: {
        password: { value: preparedPassword, password: PASSWORD },
        token: { value: preparedToken, token }
    }
};
writeFileSync(new URL('../fixtures/vectors.json', import.meta.url), JSON.stringify(vectors, null, 1) + '\n');
console.log('wrote fixtures/vectors.json');
process.exit(0);
