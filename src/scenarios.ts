// The ids of the scenarios: "<file without .test.ts>: <test name>", read from scenarios/*.test.ts without running
// them, so the coverage manifest can name what covers an item and fail when a named scenario is gone.

import { readdirSync, readFileSync } from 'node:fs';

const SCENARIO_DIR = new URL('../scenarios/', import.meta.url);

/**
 * The test names declared in a scenario file's source. Scenarios name their tests with a single-quoted string,
 * `test('name', ...)`, the form read here; a name written otherwise is not seen, and a manifest entry naming it
 * fails the check rather than passing
 */
export function testNames(source: string): string[] {
    return [...source.matchAll(/^\s*test\(\s*'((?:[^'\\]|\\.)*)'/gm)].map(match => (match[1] as string).replace(/\\'/g, "'"));
}

/** Every scenario id */
export function scenarioIds(): string[] {
    return readdirSync(SCENARIO_DIR)
        .filter(file => file.endsWith('.test.ts'))
        .sort()
        .flatMap(file => testNames(readFileSync(new URL(file, SCENARIO_DIR), 'utf8')).map(name => `${file.replace(/\.test\.ts$/, '')}: ${name}`));
}
