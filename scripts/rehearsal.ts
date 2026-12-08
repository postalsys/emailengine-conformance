// The rehearsal (plan phase 7): deliberate bugs, each planted alone in a copy of an EmailEngine checkout, and the
// scenario suite run against every copy. A bug the suite does not fail on is a gap, and each gap gets a scenario.
// An unmodified copy runs first, so a failure that is not the bug's is not counted for it.
//
//   EE_SOURCE=/path/to/emailengine EE_SUT_REDIS=redis://127.0.0.1:6379 EE_CI_LICENSE_TOKEN=... \
//   node scripts/rehearsal.ts [--parallel 3] [--only id,id]
//   EE_SOURCE=/path/to/emailengine node scripts/rehearsal.ts --report   (the report again, from the last run's logs)
//
// EE_SOURCE is a clone of its own with node_modules installed, not a checkout someone is working in: every copy is a
// worktree of it, at its HEAD.
//
// Each of the parallel runs gets two databases of its own on the Redis server EE_SUT_REDIS names (slot k: 2k+1 and
// 2k+2, the second for scenarios that run two builds side by side); a slot runs its copies one after another. The upgrade tier is left
// out: its webhook receiver listens on a fixed port that parallel runs cannot share. Writes rehearsal/report.md.

import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

export interface Bug {
    id: string;
    file: string;
    find: string;
    replace: string;
    description: string;
}

export interface Outcome {
    id: string;
    description: string;
    /** tests that failed, as `file: test name` */
    failed: string[];
    /** the run itself could not complete (a timeout, the copy not starting) */
    error?: string | undefined;
}

/** Plants a bug: its text must occur exactly once, so a moved line fails loudly instead of planting nothing */
export function plant(source: string, bug: Bug): string {
    const count = source.split(bug.find).length - 1;
    if (count !== 1) {
        throw new Error(`Bug ${bug.id}: the text to replace occurs ${count} times in ${bug.file}`);
    }
    return source.replace(bug.find, bug.replace);
}

/**
 * The tests a run reported failing, from node --test's spec output, as `file: test name`. Counted per test, not per
 * file: a file holds unrelated tests, and one of them failing for its own reasons would credit every bug with a catch.
 */
export function failedTests(output: string): string[] {
    const tests = new Set<string>();
    for (const match of output.matchAll(/test at scenarios[\\/]([\w.-]+\.test\.ts):\d+:\d+\r?\n✖ (.+?)(?: \([\d.]+m?s\))?\r?$/gm)) {
        tests.add(`${match[1]}: ${match[2]}`);
    }
    // a file that failed outside any test (a hook, a crash) is listed under its own name
    for (const match of output.matchAll(/^✖ scenarios[\\/]([\w.-]+\.test\.ts)/gm)) {
        tests.add(match[1]);
    }
    return [...tests].sort();
}

/** Bugs caught: some test failed that the unmodified copy passed */
export function caught(outcome: Outcome, baseline: Outcome): string[] {
    return outcome.failed.filter(test => !baseline.failed.includes(test));
}

/**
 * Tests that failed under at least this many bugs are noise rather than catches: a test that fails whatever is planted
 * (the export download every build deleted from under another) once failed under 5 of 12. Two is not enough to call
 * it noise, because one bug that breaks rendering everywhere fails a test beside the bug the test exists for.
 */
export const NOISE_AT = 3;

/** Tests that failed under NOISE_AT bugs or more, with how many */
export function repeatedFailures(outcomes: Outcome[], baseline: Outcome): Map<string, number> {
    const counts = new Map<string, number>();
    for (const outcome of outcomes) {
        for (const test of caught(outcome, baseline)) {
            counts.set(test, (counts.get(test) || 0) + 1);
        }
    }
    return new Map([...counts].filter(([, count]) => count >= NOISE_AT));
}

function copyOf(source: string, bug: Bug | null): string {
    const dir = mkdtempSync(join(tmpdir(), `ee-rehearsal-${bug ? bug.id : 'baseline'}-`));
    rmSync(dir, { recursive: true });
    execFileSync('git', ['-C', source, 'worktree', 'add', '--detach', '--quiet', dir, 'HEAD']);
    symlinkSync(join(source, 'node_modules'), join(dir, 'node_modules'));
    if (bug) {
        const path = join(dir, bug.file);
        writeFileSync(path, plant(readFileSync(path, 'utf8'), bug));
    }
    return dir;
}

function stopGroup(pid: number | undefined): void {
    if (!pid) {
        return;
    }
    try {
        process.kill(process.platform === 'win32' ? pid : -pid, 'SIGTERM');
    } catch {
        // already gone
    }
}

/** The two databases of a parallel slot */
export function slotDatabases(slot: number): [number, number] {
    return [2 * slot + 1, 2 * slot + 2];
}

function run(copy: string, slot: number, label: string): Promise<{ output: string; error?: string | undefined }> {
    const scenarios = readdirSync(join(ROOT, 'scenarios'))
        .filter(name => name.endsWith('.test.ts') && name !== 'upgrade-snapshot.test.ts')
        .map(name => join('scenarios', name));
    const [db, secondDb] = slotDatabases(slot);
    const redis = new URL(process.env.EE_SUT_REDIS!);
    redis.pathname = `/${db}`;
    const second = new URL(redis);
    second.pathname = `/${secondDb}`;
    return new Promise(resolve => {
        const child = spawn(process.execPath, ['--test', '--test-concurrency=1', '--test-force-exit', '--disable-warning=ExperimentalWarning', ...scenarios], {
            cwd: ROOT,
            // a group of its own, so a timeout takes the builds and servers down with the runner instead of orphaning
            // them on the database the next run uses
            detached: process.platform !== 'win32',
            env: {
                ...process.env,
                EE_SUT_CMD: `node ${join(copy, 'bin', 'emailengine.js')}`,
                EE_SUT_REDIS: redis.toString(),
                EE_SUT_REDIS_SECOND: second.toString()
            }
        });
        let output = '';
        child.stdout.on('data', chunk => (output += chunk));
        child.stderr.on('data', chunk => (output += chunk));
        // a killed test runner reports its own exit code, so the timeout is recorded here rather than read off it
        let timedOut = false;
        const timer = setTimeout(
            () => {
                timedOut = true;
                stopGroup(child.pid);
            },
            2 * 60 * 60 * 1000
        );
        child.on('close', code => {
            clearTimeout(timer);
            console.log(`${new Date().toISOString()} ${label} finished (exit ${code})`);
            resolve({ output, error: timedOut ? 'timed out' : undefined });
        });
    });
}

async function main(): Promise<void> {
    const source = process.env.EE_SOURCE;
    const args = process.argv.slice(2);
    // a report from stored logs needs the checkout only, for the commit it names
    if (!source || (!process.env.EE_SUT_REDIS && !args.includes('--report'))) {
        throw new Error('Set EE_SOURCE (an EmailEngine checkout with node_modules) and EE_SUT_REDIS (a Redis server)');
    }
    const parallel = Number(args[args.indexOf('--parallel') + 1]) || 3;
    const only = args.includes('--only') ? args[args.indexOf('--only') + 1].split(',') : null;
    const bugs = (JSON.parse(readFileSync(join(ROOT, 'rehearsal/bugs.json'), 'utf8')) as Bug[]).filter(bug => !only || only.includes(bug.id));

    const sha = execFileSync('git', ['-C', source, 'rev-parse', '--short', 'HEAD']).toString().trim();
    const results = new Map<string, Outcome>();
    // --report rebuilds the report from the logs of the last run, without running anything
    if (args.includes('--report')) {
        for (const id of ['baseline', ...bugs.map(bug => bug.id)]) {
            const output = readFileSync(join(ROOT, 'rehearsal', `${id}.log`), 'utf8');
            results.set(id, { id, description: '', failed: failedTests(output) });
        }
        writeReport(bugs, results, sha);
        return;
    }
    const copies: string[] = [];
    const runJob = async (bug: Bug | null, slot: number) => {
        const id = bug ? bug.id : 'baseline';
        const copy = copyOf(source, bug);
        copies.push(copy);
        console.log(`${new Date().toISOString()} ${id} started on databases ${slotDatabases(slot).join(' and ')}`);
        const { output, error } = await run(copy, slot, id);
        writeFileSync(join(ROOT, 'rehearsal', `${id}.log`), output);
        results.set(id, { id, description: bug ? bug.description : 'no bug planted', failed: failedTests(output), error });
    };
    let next = 0;
    const worker = async (slot: number) => {
        while (next < bugs.length) {
            await runJob(bugs[next++], slot);
        }
    };
    try {
        // the baseline runs alone and first: a setup that cannot even pass the smoke tier would make every bug look caught
        await runJob(null, 0);
        const baseline = results.get('baseline')!;
        if (baseline.error || baseline.failed.some(test => test.startsWith('smoke.test.ts'))) {
            throw new Error(`The unmodified copy did not pass the smoke tier (${baseline.error || baseline.failed.join(', ')}); see rehearsal/baseline.log`);
        }
        if (parallel > 7) {
            throw new Error('At most 7 parallel runs: each takes two of the 16 databases, and the first is left alone');
        }
        await Promise.all(Array.from({ length: Math.min(parallel, bugs.length) }, (_, slot) => worker(slot)));
    } finally {
        for (const copy of copies) {
            execFileSync('git', ['-C', source, 'worktree', 'remove', '--force', copy]);
        }
    }

    writeReport(bugs, results, sha);
}

/** Writes rehearsal/report.md: every bug with the tests that caught it */
function writeReport(bugs: Bug[], results: Map<string, Outcome>, sha: string): void {
    const baseline = results.get('baseline')!;
    const lines = [
        '# Rehearsal report',
        '',
        `Recorded ${new Date().toISOString()} against EmailEngine ${sha}.`,
        '',
        `Baseline (no bug planted): ${baseline.failed.length ? `failed ${baseline.failed.join(', ')}` : 'every scenario passed'}${baseline.error ? ` (${baseline.error})` : ''}.`,
        '',
        '| Bug | Caught by |',
        '| --- | --- |'
    ];
    const repeated = repeatedFailures(
        bugs.map(bug => results.get(bug.id)!),
        baseline
    );
    let missed = 0;
    for (const bug of bugs) {
        const outcome = results.get(bug.id)!;
        const by = caught(outcome, baseline);
        // a catch counts only through a test that is not noise
        const own = by.filter(test => !repeated.has(test));
        if (!own.length) {
            missed++;
        }
        const listed = by.map(test => (repeated.has(test) ? `\`${test}\` (failed under ${repeated.get(test)} bugs, noise, not counted)` : `\`${test}\``));
        lines.push(
            `| ${bug.description} (\`${bug.id}\`) | ${own.length ? '' : `**missed**${outcome.error ? ` (${outcome.error})` : ''}${listed.length ? '; ' : ''}`}${listed.join('<br>')} |`
        );
    }
    lines.push('', `${bugs.length - missed} of ${bugs.length} caught.`, '');
    writeFileSync(join(ROOT, 'rehearsal/report.md'), lines.join('\n'));
    console.log(lines.join('\n'));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    main().catch(err => {
        console.error(err);
        process.exitCode = 1;
    });
}
