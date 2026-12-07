import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { checkManifest, diffItems, summarize, surfaceItemIds, type Manifest, type Surface } from '../src/coverage.ts';
import { scenarioIds, testNames } from '../src/scenarios.ts';

const readJson = (relative: string) => JSON.parse(readFileSync(new URL(relative, import.meta.url), 'utf8'));

const surface: Surface = {
    routes: [{ method: 'GET', path: '/v1/accounts', auth: 'api-token/required', surface: 'api' }],
    webhookEvents: [{ event: 'messageNew', name: 'New email', description: 'A new email is found' }],
    settings: [{ key: 'webhooks' }],
    environment: ['EENGINE_PORT'],
    cli: ['(server)', 'tokens issue']
};

const complete = (): Manifest => ({
    items: {
        'route:GET /v1/accounts': { status: 'covered', scenarios: ['accounts-list'] },
        'event:messageNew': { status: 'planned', phase: 3 },
        'setting:webhooks': { status: 'planned', phase: 5 },
        'env:EENGINE_PORT': { status: 'planned', phase: 2 },
        'cli:(server)': { status: 'planned', phase: 2 },
        'cli:tokens issue': { status: 'dropped', reason: 'not part of the contract' },
        'area:scale': { status: 'planned', phase: 3 },
        'runtime:node-metrics': { status: 'dropped', decision: 'drop', reason: 'Node runtime only' }
    }
});

test('every kind of surface item gets an id', () => {
    assert.deepEqual(surfaceItemIds(surface), [
        'route:GET /v1/accounts',
        'event:messageNew',
        'setting:webhooks',
        'env:EENGINE_PORT',
        'cli:(server)',
        'cli:tokens issue'
    ]);
});

test('a complete manifest has no problems', () => {
    assert.deepEqual(checkManifest(complete(), surface, ['accounts-list']), []);
});

test('an item of the surface that the manifest lacks is reported', () => {
    const manifest = complete();
    delete manifest.items['event:messageNew'];
    assert.deepEqual(checkManifest(manifest, surface, ['accounts-list']), ['event:messageNew: not in the manifest; mark it covered, planned or dropped']);
});

test('an entry the surface no longer has is reported, but areas and runtime items are the manifest own', () => {
    const manifest = complete();
    manifest.items['route:GET /v1/gone'] = { status: 'planned', phase: 3 };
    assert.deepEqual(checkManifest(manifest, surface, ['accounts-list']), ['route:GET /v1/gone: in the manifest but not in the surface; remove it']);
});

test('each status needs what makes it checkable', () => {
    const manifest = complete();
    manifest.items['route:GET /v1/accounts'] = { status: 'covered', scenarios: ['missing-scenario'] };
    manifest.items['event:messageNew'] = { status: 'planned', phase: 9 };
    manifest.items['cli:tokens issue'] = { status: 'dropped', reason: '  ' };
    manifest.items['setting:webhooks'] = { status: 'covered' };
    manifest.items['env:EENGINE_PORT'] = { status: 'unsure' as never };
    manifest.items['runtime:node-metrics'] = { status: 'dropped', reason: 'Node runtime only' };
    assert.deepEqual(checkManifest(manifest, surface, []), [
        'route:GET /v1/accounts: covered by "missing-scenario", which does not exist',
        'event:messageNew: planned for no phase (1 to 7)',
        'setting:webhooks: covered by no scenario',
        'env:EENGINE_PORT: status must be covered, planned or dropped',
        'cli:tokens issue: dropped without a reason',
        'runtime:node-metrics: a runtime item needs a decision (keep, map, drop, replace)'
    ]);
});

test('the diff names the missing and the stale items', () => {
    const manifest = complete();
    delete manifest.items['env:EENGINE_PORT'];
    manifest.items['env:EENGINE_GONE'] = { status: 'planned', phase: 2 };
    assert.deepEqual(diffItems(manifest, surface), { missing: ['env:EENGINE_PORT'], stale: ['env:EENGINE_GONE'] });
});

test('the summary counts entries by status', () => {
    assert.deepEqual(summarize(complete()), { covered: 1, planned: 5, dropped: 2 });
});

test('the committed manifest covers the committed EmailEngine surface', () => {
    const manifest = readJson('../coverage/manifest.json') as Manifest;
    const committed = readJson('../fixtures/emailengine/surface.json') as Surface;
    // a covered entry has to name scenarios that exist
    assert.deepEqual(checkManifest(manifest, committed, scenarioIds()), []);
});

test('scenario ids are the file and the test name, read from the source', () => {
    assert.deepEqual(testNames("test('one', () => {});\n  test('it\\'s two', { skip }, async () => {});\ntest(`template`, () => {});"), ['one', "it's two"]);
    const ids = scenarioIds();
    assert.ok(ids.includes('smoke: the swagger document is served'), ids.join('\n'));
    assert.equal(new Set(ids).size, ids.length, 'scenario ids are unique');
});
