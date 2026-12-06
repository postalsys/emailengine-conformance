// Prints the coverage manifest by status and phase:
//
//   npm run coverage

import { readFileSync } from 'node:fs';

import { summarize, type Manifest } from '../src/coverage.ts';

const manifest = JSON.parse(readFileSync(new URL('../coverage/manifest.json', import.meta.url), 'utf8')) as Manifest;
const counts = summarize(manifest);
const total = counts.covered + counts.planned + counts.dropped;

console.log(`${total} items: ${counts.covered} covered, ${counts.planned} planned, ${counts.dropped} dropped`);

const byPhase = new Map<number, number>();
for (const entry of Object.values(manifest.items)) {
    if (entry.status === 'planned' && entry.phase) {
        byPhase.set(entry.phase, (byPhase.get(entry.phase) || 0) + 1);
    }
}
for (const phase of [...byPhase.keys()].sort((a, b) => a - b)) {
    console.log(`  phase ${phase}: ${byPhase.get(phase)} planned`);
}
