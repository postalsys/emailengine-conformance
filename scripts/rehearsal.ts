// The rehearsal (plan phase 7): deliberate bugs, each planted alone in a copy of an EmailEngine checkout, and the
// scenario suite run against every copy. A bug the suite does not fail on is a gap, and each gap gets a scenario.
// An unmodified copy runs first, so a failure that is not the bug's is not counted for it.
//
//   EE_SOURCE=/path/to/emailengine EE_SUT_REDIS=redis://127.0.0.1:6379 EE_CI_LICENSE_TOKEN=... \
//   node scripts/rehearsal.ts [--parallel 3] [--only id,id]
//
// Each copy gets a database of its own (1, 2, ...) on the Redis server EE_SUT_REDIS names. The upgrade tier is left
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
    /** scenario files that failed */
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

/** Which scenario files a run reported failing, from node --test's spec output */
export function failedFiles(output: string): string[] {
    const files = new Set<string>();
    for (const match of output.matchAll(/test at (scenarios[\\/][\w.-]+\.test\.ts)/g)) {
        files.add(match[1].replace(/\\/g, '/'));
    }
    for (const match of output.matchAll(/✖ (scenarios[\\/][\w.-]+\.test\.ts)/g)) {
        files.add(match[1].replace(/\\/g, '/'));
    }
    return [...files].sort();
}

/** Bugs caught: some scenario failed that the unmodified copy passed */
export function caught(outcome: Outcome, baseline: Outcome): string[] {
    return outcome.failed.filter(file => !baseline.failed.includes(file));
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

function run(copy: string, db: number, label: string): Promise<{ output: string; error?: string | undefined }> {
    const scenarios = readdirSync(join(ROOT, 'scenarios'))
        .filter(name => name.endsWith('.test.ts') && name !== 'upgrade-snapshot.test.ts')
        .map(name => join('scenarios', name));
    const redis = new URL(process.env.EE_SUT_REDIS!);
    redis.pathname = `/${db}`;
    return new Promise(resolve => {
        const child = spawn(process.execPath, ['--test', '--test-concurrency=1', '--test-force-exit', '--disable-warning=ExperimentalWarning', ...scenarios], {
            cwd: ROOT,
            // a group of its own, so a timeout takes the builds and servers down with the runner instead of orphaning
            // them on the database the next run uses
            detached: process.platform !== 'win32',
            env: { ...process.env, EE_SUT_CMD: `node ${join(copy, 'bin', 'emailengine.js')}`, EE_SUT_REDIS: redis.toString() }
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
    if (!source || !process.env.EE_SUT_REDIS) {
        throw new Error('Set EE_SOURCE (an EmailEngine checkout with node_modules) and EE_SUT_REDIS (a Redis server)');
    }
    const args = process.argv.slice(2);
    const parallel = Number(args[args.indexOf('--parallel') + 1]) || 3;
    const only = args.includes('--only') ? args[args.indexOf('--only') + 1].split(',') : null;
    const bugs = (JSON.parse(readFileSync(join(ROOT, 'rehearsal/bugs.json'), 'utf8')) as Bug[]).filter(bug => !only || only.includes(bug.id));

    const results = new Map<string, Outcome>();
    const copies: string[] = [];
    const runJob = async (bug: Bug | null, db: number) => {
        const id = bug ? bug.id : 'baseline';
        const copy = copyOf(source, bug);
        copies.push(copy);
        console.log(`${new Date().toISOString()} ${id} started on database ${db}`);
        const { output, error } = await run(copy, db, id);
        writeFileSync(join(ROOT, 'rehearsal', `${id}.log`), output);
        results.set(id, { id, description: bug ? bug.description : 'no bug planted', failed: failedFiles(output), error });
    };
    const jobs = bugs.map((bug, i) => ({ bug, db: i + 2 }));
    let next = 0;
    const worker = async () => {
        while (next < jobs.length) {
            const { bug, db } = jobs[next++];
            await runJob(bug, db);
        }
    };
    try {
        // the baseline runs alone and first: a setup that cannot even pass the smoke tier would make every bug look caught
        await runJob(null, 1);
        const baseline = results.get('baseline')!;
        if (baseline.error || baseline.failed.includes('scenarios/smoke.test.ts')) {
            throw new Error(`The unmodified copy did not pass the smoke tier (${baseline.error || baseline.failed.join(', ')}); see rehearsal/baseline.log`);
        }
        await Promise.all(Array.from({ length: Math.min(parallel, jobs.length) }, worker));
    } finally {
        for (const copy of copies) {
            execFileSync('git', ['-C', source, 'worktree', 'remove', '--force', copy]);
        }
    }

    const baseline = results.get('baseline')!;
    const lines = [
        '# Rehearsal report',
        '',
        `Recorded ${new Date().toISOString()} against EmailEngine ${execFileSync('git', ['-C', source, 'rev-parse', '--short', 'HEAD']).toString().trim()}.`,
        '',
        `Baseline (no bug planted): ${baseline.failed.length ? `failed ${baseline.failed.join(', ')}` : 'every scenario passed'}${baseline.error ? ` (${baseline.error})` : ''}.`,
        '',
        '| Bug | Caught by |',
        '| --- | --- |'
    ];
    let missed = 0;
    for (const bug of bugs) {
        const outcome = results.get(bug.id)!;
        const by = caught(outcome, baseline);
        if (!by.length) {
            missed++;
        }
        lines.push(
            `| ${bug.description} (\`${bug.id}\`) | ${by.length ? by.map(file => `\`${file.replace('scenarios/', '')}\``).join(', ') : `**missed**${outcome.error ? ` (${outcome.error})` : ''}`} |`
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
