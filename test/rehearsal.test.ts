// The rehearsal runner's planting, failure reading and attribution
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { NOISE_AT, caught, failedTests, plant, repeatedFailures, slotDatabases, type Bug } from '../scripts/rehearsal.ts';

const bug: Bug = { id: 'x', file: 'f.js', find: "digest('base64url')", replace: "digest('hex')", description: 'd' };

test('a bug is planted where its text occurs once, and refused otherwise', () => {
    assert.equal(plant("a.digest('base64url');", bug), "a.digest('hex');");
    assert.throws(() => plant('nothing to replace', bug), /occurs 0 times/);
    assert.throws(() => plant("digest('base64url') digest('base64url')", bug), /occurs 2 times/);
});

test('failed tests are read off the spec output as file and name, on any platform', () => {
    const output = [
        '✔ scenarios/smoke.test.ts (1ms)',
        'test at scenarios/ui-tls.test.ts:12:1',
        '✖ the page loads (12.5ms)',
        'test at scenarios\\metrics.test.ts:3:1\r',
        '✖ HELP text is stable (3s)\r',
        '✖ scenarios/templates.test.ts'
    ].join('\n');
    assert.deepEqual(failedTests(output), ['metrics.test.ts: HELP text is stable', 'templates.test.ts', 'ui-tls.test.ts: the page loads']);
});

test('a bug counts as caught only by failures the unmodified copy did not have', () => {
    const baseline = { id: 'baseline', description: '', failed: ['flaky.test.ts: a'] };
    assert.deepEqual(caught({ id: 'x', description: '', failed: ['flaky.test.ts: a', 'metrics.test.ts: b'] }, baseline), ['metrics.test.ts: b']);
    assert.deepEqual(caught({ id: 'y', description: '', failed: ['flaky.test.ts: a'] }, baseline), []);
});

test('a test failing under NOISE_AT bugs is noise, and one failing under two is not', () => {
    const baseline = { id: 'baseline', description: '', failed: [] };
    const outcomes = [
        { id: 'x', description: '', failed: ['export.test.ts: e', 'ui.test.ts: passkey'] },
        { id: 'y', description: '', failed: ['export.test.ts: e', 'ui.test.ts: passkey'] },
        { id: 'z', description: '', failed: ['export.test.ts: e'] }
    ];
    assert.equal(NOISE_AT, 3);
    assert.deepEqual([...repeatedFailures(outcomes, baseline)], [['export.test.ts: e', 3]]);
});

test('every listed bug plants into the source it names', { skip: process.env.EE_SOURCE ? false : 'needs EE_SOURCE' }, () => {
    const bugs = JSON.parse(readFileSync(new URL('../rehearsal/bugs.json', import.meta.url), 'utf8')) as Bug[];
    for (const entry of bugs) {
        plant(readFileSync(`${process.env.EE_SOURCE}/${entry.file}`, 'utf8'), entry);
    }
});

test('each parallel slot has two databases no other slot uses, and none is database 0', () => {
    const used = [0, 1, 2, 3, 4, 5, 6].flatMap(slot => slotDatabases(slot));
    assert.equal(new Set(used).size, used.length);
    assert.ok(Math.min(...used) >= 1 && Math.max(...used) <= 15);
});
