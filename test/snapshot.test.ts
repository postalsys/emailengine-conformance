// The snapshot tier's Redis reply parser and its placeholders
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseReply, RedisError } from '../src/runner/redis-client.ts';
import { decodeValue, encodeValue, keyPattern } from '../src/runner/snapshot.ts';

test('replies: simple, integer, bulk, null, nested arrays and errors', () => {
    const parse = (text: string) => parseReply(Buffer.from(text))?.value;
    assert.equal(parse('+OK\r\n'), 'OK');
    assert.equal(parse(':42\r\n'), 42);
    assert.deepEqual(parse('$5\r\nhello\r\n'), Buffer.from('hello'));
    assert.equal(parse('$-1\r\n'), null);
    assert.deepEqual(parse('*2\r\n$1\r\na\r\n*1\r\n:1\r\n'), [Buffer.from('a'), [1]]);
    assert.ok(parse('-ERR nope\r\n') instanceof RedisError);
});

test('a reply that has not fully arrived is not parsed yet', () => {
    assert.equal(parseReply(Buffer.from('$5\r\nhel')), null);
    assert.equal(parseReply(Buffer.from('*2\r\n$1\r\na\r\n')), null);
});

test('a bulk string may hold line ends', () => {
    assert.deepEqual(parseReply(Buffer.from('$4\r\na\r\nb\r\n'))?.value, Buffer.from('a\r\nb'));
});

test("run-specific values become placeholders and come back as the next run's values", () => {
    const recorded = encodeValue(Buffer.from('{"host":"127.0.0.1","port":61001,"url":"http://127.0.0.1:61000/x"}'), [
        ['61001', '{{IMAP_PORT}}'],
        ['http://127.0.0.1:61000', '{{BASE_URL}}']
    ]);
    assert.equal(recorded.text, '{"host":"127.0.0.1","port":{{IMAP_PORT}},"url":"{{BASE_URL}}/x"}');
    const restored = decodeValue(recorded, [
        ['52002', '{{IMAP_PORT}}'],
        ['http://127.0.0.1:52000', '{{BASE_URL}}']
    ]);
    assert.equal(restored.toString(), '{"host":"127.0.0.1","port":52002,"url":"http://127.0.0.1:52000/x"}');
});

test('bytes that are not utf8 are kept as they are', () => {
    const bytes = Buffer.from([0xff, 0x00, 0x81]);
    const recorded = encodeValue(bytes, [['x', '{{X}}']]);
    assert.equal(recorded.base64, bytes.toString('base64'));
    assert.deepEqual(decodeValue(recorded, []), bytes);
});

test('a key pattern names what a build generates and keeps what it chose', () => {
    assert.equal(keyPattern('bull:submit:1a250c47ea01f67cc05'), 'bull:submit:<id>');
    assert.equal(keyPattern('stats:apiCall:success:20261207'), 'stats:apiCall:success:<date>');
    assert.equal(keyPattern('exp:upgrade-acct:exp_481c5cd4b66212a0a8bc7667'), 'exp:upgrade-acct:<id>');
    assert.equal(keyPattern('webauthn:cred:Q_-jNhu2qT2LncEpMjwzoGd7Ac63XMYHqfmbD8YkYPM'), 'webauthn:cred:<id>');
    // a name the suite chose stays a name, however long
    assert.equal(keyPattern('account:upgrade-second-account:mailboxes'), 'account:upgrade-second-account:mailboxes');
    assert.equal(keyPattern('webauthn:creds:admin'), 'webauthn:creds:admin');
    assert.equal(keyPattern('rl:60:14166109:login:ip:127.0.0.1'), 'rl:<n>:<n>:login:ip:127.0.0.1');
    assert.equal(keyPattern('iam:upgrade-acct:h:pp8vqhpyh90buw26yo4hutu54qvmb1o'), 'iam:upgrade-acct:h:<id>');
    assert.equal(keyPattern('tpl::c'), 'tpl::c');
});
