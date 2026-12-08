import { test } from 'node:test';
import assert from 'node:assert/strict';

import { readSecondRedisUrl, readSutConfig, SutConfigError } from '../src/sut.ts';

const REDIS = 'redis://127.0.0.1:6379/14';

test('reads the start command and Redis URL', () => {
    assert.deepEqual(readSutConfig({ EE_SUT_CMD: ' ./emailengine ', EE_SUT_REDIS: REDIS }), { command: './emailengine', redisUrl: REDIS });
});

test('requires a start command', () => {
    assert.throws(() => readSutConfig({ EE_SUT_REDIS: REDIS }), SutConfigError);
});

test('requires a Redis URL that names a database, since the suite flushes it', () => {
    for (const EE_SUT_REDIS of [undefined, 'redis://127.0.0.1:6379', 'redis://127.0.0.1:6379/', 'http://127.0.0.1/1', 'not a url']) {
        assert.throws(() => readSutConfig({ EE_SUT_CMD: 'x', EE_SUT_REDIS }), SutConfigError, String(EE_SUT_REDIS));
    }
    assert.equal(readSutConfig({ EE_SUT_CMD: 'x', EE_SUT_REDIS: 'rediss://h:6380/3' }).redisUrl, 'rediss://h:6380/3');
});

test('a second database is the next one on the same server, or the one given', () => {
    const env = { EE_SUT_CMD: 'node server.js', EE_SUT_REDIS: 'redis://127.0.0.1:6379/14' };
    assert.equal(readSecondRedisUrl(env), 'redis://127.0.0.1:6379/15');
    assert.equal(readSecondRedisUrl({ ...env, EE_SUT_REDIS_SECOND: 'redis://127.0.0.1:6380/3' }), 'redis://127.0.0.1:6380/3');
    assert.throws(() => readSecondRedisUrl({ ...env, EE_SUT_REDIS: 'redis://127.0.0.1:6379/15' }), SutConfigError);
    assert.throws(() => readSecondRedisUrl({ ...env, EE_SUT_REDIS_SECOND: 'redis://127.0.0.1:6379' }), SutConfigError);
});
