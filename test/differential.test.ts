// The differential runner's comparison and its allowlist
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { jsonDifferences, unexplained } from '../scripts/differential.ts';

test('differences are reported by JSON pointer', () => {
    const a = { status: 400, fields: [{ path: 'to' }], header: 'x/y' };
    const b = { status: 422, fields: [{ path: 'to' }, { path: 'cc' }], header: 'x/y' };
    assert.deepEqual(
        jsonDifferences('f.json', a, b).map(d => d.pointer),
        ['/status', '/fields/1']
    );
    assert.deepEqual(jsonDifferences('f.json', { 'a/b': 1 }, { 'a/b': 2 })[0].pointer, '/a~1b');
    assert.deepEqual(jsonDifferences('f.json', [1], { 0: 1 })[0].pointer, '/', 'an array is not an object');
});

test('the allowlist covers a pointer and what is below it, in its own file only', () => {
    const differences = [
        { file: 'metrics.json', pointer: '/families/ee_new/type', a: undefined, b: 'gauge' },
        { file: 'metrics.json', pointer: '/families/ee_newer', a: undefined, b: {} },
        { file: 'templates.json', pointer: '/families/ee_new', a: 1, b: 2 }
    ];
    const allowed = [{ file: 'metrics.json', pointer: '/families/ee_new', reason: 'a metric added in the newer build' }];
    assert.deepEqual(
        unexplained(differences, allowed).map(d => `${d.file} ${d.pointer}`),
        ['metrics.json /families/ee_newer', 'templates.json /families/ee_new']
    );
});
