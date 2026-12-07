// Where a scenario's golden lives: goldens/ in the repository, or EE_GOLDENS_DIR, where the differential runner
// (scripts/differential.ts) has each of two builds record its own set to compare.

import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

export function goldenUrl(name: string): URL {
    const dir = process.env.EE_GOLDENS_DIR;
    return dir ? pathToFileURL(join(dir, name)) : new URL(`../goldens/${name}`, import.meta.url);
}
