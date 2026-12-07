// The rehearsal runner's planting, failure reading and attribution
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { caught, failedFiles, plant, type Bug } from '../scripts/rehearsal.ts';

const bug: Bug = { id: 'x', file: 'f.js', find: "digest('base64url')", replace: "digest('hex')", description: 'd' };

test('a bug is planted where its text occurs once, and refused otherwise', () => {
    assert.equal(plant("a.digest('base64url');", bug), "a.digest('hex');");
    assert.throws(() => plant('nothing to replace', bug), /occurs 0 times/);
    assert.throws(() => plant("digest('base64url') digest('base64url')", bug), /occurs 2 times/);
});

test('failed scenario files are read off the spec output, on any platform', () => {
    const output = [
        '✔ scenarios/smoke.test.ts (1ms)',
        'test at scenarios/ui-tls.test.ts:12:1',
        'test at scenarios\\metrics.test.ts:3:1',
        '✖ scenarios/templates.test.ts (2ms)'
    ].join('\n');
    assert.deepEqual(failedFiles(output), ['scenarios/metrics.test.ts', 'scenarios/templates.test.ts', 'scenarios/ui-tls.test.ts']);
});

test('a bug counts as caught only by failures the unmodified copy did not have', () => {
    const baseline = { id: 'baseline', description: '', failed: ['scenarios/flaky.test.ts'] };
    assert.deepEqual(caught({ id: 'x', description: '', failed: ['scenarios/flaky.test.ts', 'scenarios/metrics.test.ts'] }, baseline), [
        'scenarios/metrics.test.ts'
    ]);
    assert.deepEqual(caught({ id: 'y', description: '', failed: ['scenarios/flaky.test.ts'] }, baseline), []);
});

test('every listed bug plants into the source it names', { skip: process.env.EE_SOURCE ? false : 'needs EE_SOURCE' }, () => {
    const bugs = JSON.parse(readFileSync(new URL('../rehearsal/bugs.json', import.meta.url), 'utf8')) as Bug[];
    for (const entry of bugs) {
        plant(readFileSync(`${process.env.EE_SOURCE}/${entry.file}`, 'utf8'), entry);
    }
});
