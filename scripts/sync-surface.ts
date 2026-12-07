// Copies the surface fixture and the OpenAPI golden from an EmailEngine checkout into
// fixtures/emailengine/, records the commit they came from, and lists what the coverage manifest has
// to gain or lose:
//
//   npm run sync-surface -- ../emailengine
//
// The checkout's own test/conformance-surface-test.js and test/openapi-golden-test.js keep their
// copies current, so this is the step that moves a change of EmailEngine's surface or published API
// document into the suite. Nothing else of the checkout is read.

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { diffItems, type Manifest, type Surface } from '../src/coverage.ts';

const checkout = resolve(process.argv[2] || '../emailengine');
const source = join(checkout, 'test', 'fixtures', 'conformance-surface.json');
const target = new URL('../fixtures/emailengine/surface.json', import.meta.url);
const sourceInfo = new URL('../fixtures/emailengine/source.json', import.meta.url);
const manifestPath = new URL('../coverage/manifest.json', import.meta.url);

const text = readFileSync(source, 'utf8');
const surface = JSON.parse(text) as Surface;
writeFileSync(target, text);
writeFileSync(new URL('../fixtures/emailengine/openapi.json', import.meta.url), readFileSync(join(checkout, 'test', 'fixtures', 'openapi-golden.json')));

// git is a developer tool here, never something the suite runs against a build
const git = (...args: string[]) => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8' }).trim();
const info = {
    repository: 'postalsys/emailengine',
    commit: git('rev-parse', 'HEAD'),
    dirty: git('status', '--porcelain', '--', 'test/fixtures/conformance-surface.json', 'test/fixtures/openapi-golden.json') !== ''
};
writeFileSync(sourceInfo, JSON.stringify(info, null, 4) + '\n');

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest;
const { missing, stale } = diffItems(manifest, surface);
const problems = [...missing.map(id => `add ${id}`), ...stale.map(id => `remove ${id}`)];

console.log(`Copied the surface of ${info.commit.slice(0, 12)}${info.dirty ? ' (with uncommitted changes to it)' : ''}`);
console.log(problems.length ? `Update coverage/manifest.json:\n  ${problems.join('\n  ')}` : 'The manifest already lists every item.');
