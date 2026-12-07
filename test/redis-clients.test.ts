// The check that refuses to start a build while another client is on its Redis database
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { foreignClients } from '../src/runner/redis.ts';

const LIST = [
    'id=7 addr=127.0.0.1:50001 laddr=127.0.0.1:6390 fd=8 name= age=12 idle=0 flags=N db=0 sub=0 cmd=client|list',
    'id=9 addr=127.0.0.1:50002 laddr=127.0.0.1:6390 fd=9 name=ee age=300 idle=1 flags=N db=0 sub=0 cmd=brpoplpush',
    'id=10 addr=127.0.0.1:50003 laddr=127.0.0.1:6390 fd=10 name=other age=5 idle=1 flags=N db=10 sub=0 cmd=get',
    ''
].join('\n');

test('only other clients of the same database are reported', () => {
    assert.deepEqual(foreignClients(LIST, 0, '7'), ['127.0.0.1:50002 (connected 300 s, name "ee")']);
});

test('the asking client and other databases are not', () => {
    assert.deepEqual(foreignClients(LIST, 1, '7'), []);
    assert.deepEqual(foreignClients(LIST.split('\n').slice(0, 1).join('\n'), 0, '7'), []);
    // db=1 must not match db=10
    assert.deepEqual(foreignClients(LIST, 1, '99'), []);
});
