#!/usr/bin/env node
// verify-all — run the tools/ harnesses and report the result.
//
// Harnesses run in-process against ONE shared static server and ONE
// pooled Playwright browser (fresh context per harness/scenario), fed
// through a bounded job pool — no child processes, no browser launch
// per harness. Output is captured per task (AsyncLocalStorage, see
// lib.js) and printed grouped afterwards; exit code is non-zero if
// anything fails. Individual harnesses still run standalone exactly as
// before (`node tools/verify-settings.js`).
//
// Usage:
//   node tools/verify-all.js                      # every harness
//   node tools/verify-all.js --changed            # only harnesses affected by uncommitted changes
//   node tools/verify-all.js --backend playwright # force one backend for the browser harnesses
//   node tools/verify-all.js --backend all        # browser harnesses on both backends
//   node tools/verify-all.js --backend lightpanda
//   node tools/verify-all.js --timeout 240        # per-harness timeout in seconds (default 180)
//   node tools/verify-all.js --jobs 2             # parallel tasks (default: CPU-derived, 2-4)
//   node tools/verify-all.js --shots all          # screenshot every shot (default: fail/off per lib)
//   node tools/verify-all.js --report FILE        # also write a JSON result report
//   node tools/verify-all.js --verbose            # print full output of passing harnesses too
//   node tools/verify-all.js --list               # print the planned harness list and exit
//
// verify-edge-cases.js is always Playwright (it mocks the Puter API via route
// interception, which lightpanda can't do); verify-mobile.js is Playwright-only
// and is reported as SKIP (not a vacuous PASS) when the resolved backend is
// lightpanda.
//
// --changed mode (used by the pre-commit hook): files are classified into
//   "skip" (docs/meta — no verification needed), "harnesses X" (only those
//   harnesses are affected) and "all" (everything else). App code, tools/
//   infrastructure and unknown paths always select the full suite; when git
//   is unavailable or the tree is clean, behavior is as documented above.

const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { Runtime, executeSuite, captureRun, parseArgs, detectBackend, shotsMode } = require('./lib.js');

const REPO_ROOT = path.resolve(__dirname, '..');
const args = parseArgs();

// Harnesses that accept --backend; edge-cases always uses playwright.
const BROWSER_HARNESSES = ['verify-settings', 'verify-custom-themes', 'verify-theme-editor', 'verify-mobile'];
const EDGE_CASES = 'verify-edge-cases';
const ALL_HARNESSES = [...BROWSER_HARNESSES, EDGE_CASES];

// Map a harness source file to the harness it verifies
const HARNESS_BY_FILE = {
    'tools/verify-settings.js': 'verify-settings',
    'tools/verify-custom-themes.js': 'verify-custom-themes',
    'tools/verify-theme-editor.js': 'verify-theme-editor',
    'tools/verify-mobile.js': 'verify-mobile',
    'tools/verify-edge-cases.js': 'verify-edge-cases',
};

// Paths that never affect the app — a commit touching only these skips verification
const SKIP_PATH_RE = /(\.md$)|(^LICENSE)|(^LICENCE)|(^\.gitignore$)|(^\.githooks\/)|(^\.github\/)|(^\.fallow)|(^tools\/\.env)|(^tools\.env)/i;

const BACKENDS = ['auto', 'lightpanda', 'playwright', 'all'];
const backendArg = (args.get('backend') || process.env.BACKEND || 'auto').toLowerCase();
if (!BACKENDS.includes(backendArg)) {
    console.error(`[verify-all] Unknown --backend "${backendArg}" (expected ${BACKENDS.join('|')})`);
    process.exit(1);
}
const TIMEOUT_MS = Math.max(1, (parseFloat(args.get('timeout') || process.env.VERIFY_TIMEOUT || '180') || 180)) * 1000;
const baselineUrl = args.get('base-url') || process.env.BASE_URL;
const changedMode = args.has('changed');
const verbose = args.has('verbose');
let SHOTS;
try { SHOTS = shotsMode(); } catch (e) { console.error(`[verify-all] ${e.message}`); process.exit(1); }
const SCREENSHOT_DIR = args.get('screenshot-dir') || process.env.SCREENSHOT_DIR
    || path.join(os.tmpdir(), 'putergpt-tools');
const REPORT_FILE = args.get('report');
const defaultJobs = Math.min(4, Math.max(3, Math.floor((os.availableParallelism?.() || os.cpus().length) / 2)));
const JOBS = Math.max(1, parseInt(args.get('jobs') || process.env.VERIFY_JOBS || String(defaultJobs), 10) || defaultJobs);
// Edge scenarios are sub-tasks of one pool slot: with no explicit --jobs
// they keep their own adaptive concurrency (EDGE_CONCURRENCY / 4-6); an
// explicit --jobs bounds them too.
const EDGE_CONCURRENCY = (args.has('jobs') || process.env.VERIFY_JOBS) ? JOBS : undefined;

// Changed files for --changed mode: staged + unstaged tracked changes vs HEAD,
// plus untracked files. Returns null when git is unusable (caller runs all).
function dirtyPaths() {
    const git = (a) => spawnSync('git', a, { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const diff = git(['diff', '--name-only', 'HEAD']);
    if (diff.status !== 0) return null;
    const untracked = git(['ls-files', '--others', '--exclude-standard']);
    const paths = [...diff.stdout.split('\n'), ...untracked.stdout.split('\n')]
        .map(s => s.trim())
        .filter(Boolean);
    return paths;
}

// Decide which harnesses to run in --changed mode
function selectChanged() {
    const paths = dirtyPaths();
    if (paths === null) {
        console.log('[verify-all] --changed: git unavailable or not a repo — running everything');
        return { selected: ALL_HARNESSES, reason: 'git unavailable' };
    }
    const relevant = paths.filter(p => !SKIP_PATH_RE.test(p));
    if (relevant.length === 0) {
        return { selected: [], reason: 'only docs/meta files changed' };
    }
    const selected = new Set();
    for (const p of relevant) {
        const harness = HARNESS_BY_FILE[p];
        if (harness) {
            selected.add(harness);
        } else {
            // App code, shared tooling or unknown paths — full suite
            return { selected: ALL_HARNESSES, reason: `app/tooling change: ${p}` };
        }
    }
    return { selected: [...selected], reason: `harness-only change(s): ${relevant.join(', ')}` };
}

// Expand the requested backend into the concrete (harness, backend?) task list
function planTasks() {
    let harnesses = ALL_HARNESSES;
    if (changedMode) {
        const { selected, reason } = selectChanged();
        console.log(`[verify-all] --changed: ${reason}`);
        harnesses = selected;
        if (harnesses.length === 0) {
            console.log('[verify-all] nothing to verify — skipping (run without --changed to force)');
            process.exit(0);
        }
    }

    const tasks = [];
    const push = (harness, backend) => {
        const file = path.join(REPO_ROOT, 'tools', harness + '.js');
        if (!fs.existsSync(file)) {
            console.error(`[verify-all] missing harness: ${file}`);
            process.exit(1);
        }
        tasks.push({ name: backend ? `${harness} (${backend})` : harness, harness, file, backend });
    };

    for (const harness of harnesses) {
        if (!BROWSER_HARNESSES.includes(harness)) {
            if (backendArg === 'lightpanda' || backendArg === 'all') {
                console.log(`[verify-all] SKIP ${harness} (lightpanda): request interception requires Playwright; running Playwright instead`);
            }
            push(harness, 'playwright'); // Lightpanda cannot intercept requests.
            continue;
        }
        if (backendArg === 'all') {
            // Mobile needs playwright (viewport emulation); the rest run on both.
            if (harness === 'verify-mobile') {
                push(harness, 'playwright');
            } else {
                push(harness, 'lightpanda');
                push(harness, 'playwright');
            }
        } else {
            push(harness, backendArg === 'auto' ? undefined : backendArg);
        }
    }
    return tasks;
}

async function runTask(task, runtime) {
    const started = Date.now();
    const done = (code, output, extra = {}) => ({ ...task, code, output, ms: Date.now() - started, ...extra });
    try {
        const mod = require(task.file);
        if (task.harness === EDGE_CASES) {
            const store = { lines: [] };
            const browser = await runtime.getBrowser();
            const r = await captureRun(store, () => mod.runEdgeCases({
                browser,
                baseUrl: runtime.baseUrl,
                screenshotDir: SCREENSHOT_DIR,
                concurrency: EDGE_CONCURRENCY,
                scenarioTimeoutMs: TIMEOUT_MS
            }));
            return done(r.code, store.lines.join('\n'));
        }
        const resolved = task.backend || detectBackend('auto');
        // Capability gate: a harness that declares backends (e.g. mobile =
        // playwright-only) is SKIPPED on an incapable backend, not a
        // vacuous PASS.
        if (mod.backends && !mod.backends.includes(resolved)) {
            return done(0, `[verify-all] SKIP ${task.harness}: requires ${mod.backends.join('|')} (resolved backend: ${resolved})`, { skipped: true });
        }
        const r = await executeSuite(task.harness, {
            backend: resolved,
            viewport: mod.viewport,
            runtime,
            captureOutput: true,
            timeoutMs: TIMEOUT_MS,
            shots: SHOTS,
            screenshotDir: SCREENSHOT_DIR
        }, mod.fn);
        return done(r.code, r.output, { failures: r.failures });
    } catch (e) {
        return done(1, String(e && e.stack || e), { failures: [String(e && e.message || e)] });
    }
}

// Bounded worker pool; results stay in task order regardless of finish order.
async function runPool(tasks, limit, worker) {
    const results = new Array(tasks.length);
    let next = 0;
    const work = async () => {
        while (true) {
            const i = next++;
            if (i >= tasks.length) break;
            results[i] = await worker(tasks[i]);
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, work));
    return results;
}

(async () => {
    const tasks = planTasks();
    if (args.has('list')) {
        console.log(tasks.map(t => t.name).join('\n'));
        process.exit(0);
    }
    console.log(`[verify-all] running ${tasks.length} harness(es), jobs=${JOBS}: ${tasks.map(t => t.name).join(', ')}\n`);

    const runtime = new Runtime({ baseUrl: baselineUrl || null, screenshotDir: SCREENSHOT_DIR });
    const startedAt = Date.now();
    let results;
    try {
        await runtime.ensureServer();
        results = await runPool(tasks, JOBS, t => runTask(t, runtime));
    } finally {
        await runtime.close();
    }

    let failed = 0;
    let skipped = 0;
    for (const r of results) {
        const ok = r.code === 0 && !r.skipped;
        if (r.skipped) skipped++;
        else if (!ok) failed++;
        console.log(r.skipped ? `SKIP ${r.name}  (${(r.ms / 1000).toFixed(1)}s)` : `${ok ? 'PASS' : 'FAIL'} ${r.name}  (${(r.ms / 1000).toFixed(1)}s)`);
        const body = (r.output || '').trim();
        if (body && (!ok || verbose)) {
            console.log(body.split('\n').map(l => '      ' + l).join('\n'));
        }
        if (body && (r.skipped || !ok || verbose)) console.log('');
    }

    const totalMs = Date.now() - startedAt;
    console.log(failed === 0
        ? `[verify-all] PASS — all ${results.length} harness(es) succeeded (${skipped ? `${skipped} skipped, ` : ''}${(totalMs / 1000).toFixed(1)}s)`
        : `[verify-all] FAIL — ${failed} of ${results.length} harness(es) failed`);

    if (REPORT_FILE) {
        const report = {
            ok: failed === 0,
            ms: totalMs,
            jobs: JOBS,
            backend: backendArg,
            changed: changedMode,
            tasks: results.map(r => ({
                name: r.name, harness: r.harness, backend: r.backend || 'auto',
                code: r.code, skipped: !!r.skipped, ms: r.ms,
                failures: r.failures || []
            }))
        };
        try { fs.writeFileSync(REPORT_FILE, JSON.stringify(report, null, 2) + '\n'); }
        catch (e) { console.error(`[verify-all] could not write --report ${REPORT_FILE}: ${e.message}`); failed = Math.max(failed, 1); }
    }
    process.exit(failed === 0 ? 0 : 1);
})().catch(err => {
    console.error('[verify-all] FAILED:', err);
    process.exit(1);
});
