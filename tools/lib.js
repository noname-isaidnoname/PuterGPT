#!/usr/bin/env node
// Shared harness for the verification scripts in tools/.
// No app dependencies; the page is driven through a small backend-agnostic
// adapter API. Two backends are supported:
//
//   lightpanda  — spawns `lightpanda serve` and speaks raw CDP over its
//                 WebSocket (Node >= 21). Fast, zero install besides the
//                 lightpanda binary. No screenshots (no graphical engine).
//   playwright  — uses Playwright's chromium (local/global/`npm root -g`).
//                 Slower, but supports screenshots.
//
// Backend is chosen with --backend <name> / BACKEND, or auto-detected:
// lightpanda if the binary is on PATH/in ~/.local/bin, else playwright.
//
// Adapter API (identical on both backends):
//   page.goto(url)                 navigate and wait for load
//   page.evaluate(jsString)        Runtime.evaluate-style eval, returns the value
//   page.click(cssSelector)        DOM click via evaluate; throws if no match
//   page.fill(cssSelector, value)  sets value + dispatches input/change events
//   page.waitFor(jsStringExpr)     polls until the expression is truthy (10s)
//   page.waitForBoot()             #main.welcome-mode after bootstrap
//   ctx.check(cond, label)         logs PASS/FAIL, records failures
//   ctx.shot(name)                 screenshot per --shots mode (see below)
//
// Runner: executeSuite() is the reusable core (returns a result object,
// never exits); run() is the standalone CLI wrapper around it. A Runtime
// owns the shared static server / Playwright browser so verify-all can run
// every harness in-process against one browser launch instead of spawning
// a child process (and a browser) per harness.
//
// Screenshots (--shots=all|fail|off, env VERIFY_SHOTS, default fail):
//   all  capture every ctx.shot() immediately (docs captures)
//   fail capture only the last requested shot, and only if the suite fails
//   off  never capture

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const util = require('util');
const { AsyncLocalStorage } = require('async_hooks');
const { execFileSync, spawn } = require('child_process');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ================= CLI args ================= */

// One parser for every harness: supports --flag value and --flag=value.
// Unknown flags are kept in `values`/`flags` (callers read what they know);
// a --flag with no following value (end of argv or another --flag) is true.
function parseArgs(argv = process.argv.slice(2)) {
    const values = new Map();
    const flags = new Set();
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (!a.startsWith('--')) continue;
        const eq = a.indexOf('=');
        if (eq !== -1) {
            values.set(a.slice(2, eq), a.slice(eq + 1));
            flags.add(a.slice(2, eq));
        } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
            values.set(a.slice(2), argv[++i]);
            flags.add(a.slice(2));
        } else {
            flags.add(a.slice(2));
        }
    }
    return { values, flags, has: n => flags.has(n), get: n => values.get(n) };
}
let _parsedArgs = null;
function argValue(name) {
    if (!_parsedArgs) _parsedArgs = parseArgs();
    return _parsedArgs.get(name);
}
function hasFlag(name) {
    if (!_parsedArgs) _parsedArgs = parseArgs();
    return _parsedArgs.has(name);
}
// Normalise the --shots mode from flag/env; unknown values are a hard error
// so a typo can't silently change what a run captures.
function shotsMode(explicit) {
    const mode = String(explicit || argValue('shots') || process.env.VERIFY_SHOTS || 'fail').toLowerCase();
    if (!['all', 'fail', 'off'].includes(mode)) {
        throw new Error(`Unknown --shots "${mode}" (expected all|fail|off)`);
    }
    return mode;
}

/* ================= Lightpanda backend (raw CDP) ================= */

let _lightpandaBin; // undefined = not probed yet
function findLightpanda() {
    if (_lightpandaBin !== undefined) return _lightpandaBin;
    if (process.env.LIGHTPANDA_PATH && fs.existsSync(process.env.LIGHTPANDA_PATH)) {
        return (_lightpandaBin = process.env.LIGHTPANDA_PATH);
    }
    const which = spawnSync('lightpanda', ['version'], { stdio: 'ignore' });
    if (which.status === 0) return (_lightpandaBin = 'lightpanda');
    const local = path.join(os.homedir(), '.local', 'bin', 'lightpanda');
    if (fs.existsSync(local)) return (_lightpandaBin = local);
    return (_lightpandaBin = null);
}

function freePort() {
    return new Promise((resolve, reject) => {
        const srv = http.createServer();
        srv.listen(0, '127.0.0.1', () => {
            const { port } = srv.address();
            srv.close(() => resolve(port));
        });
        srv.on('error', reject);
    });
}

async function httpOk(url, timeoutMs = 1500) {
    return new Promise(resolve => {
        const req = http.get(url, res => { res.resume(); resolve(res.statusCode >= 200 && res.statusCode < 300); });
        req.on('error', () => resolve(false));
        req.setTimeout(timeoutMs, () => { req.destroy(); resolve(false); });
    });
}

class LightpandaPage {
    static async connect(ctx) {
        const bin = findLightpanda();
        const port = await freePort();
        const child = spawn(bin, ['serve', '--port', String(port)], {
            stdio: 'ignore',
            env: { ...process.env, LIGHTPANDA_DISABLE_TELEMETRY: 'true' }
        });
        const deadline = Date.now() + 15000;
        let up = false;
        while (Date.now() < deadline) {
            if (await httpOk(`http://127.0.0.1:${port}/json/version`)) { up = true; break; }
            if (child.exitCode !== null) break;
            await sleep(150);
        }
        if (!up) {
            child.kill();
            throw new Error('lightpanda serve did not start on port ' + port);
        }

        const page = new LightpandaPage(child, port, ctx);
        await page._connect();
        return page;
    }

    constructor(child, port, ctx) {
        this.child = child;
        this.port = port;
        this.ctx = ctx;
        this.id = 0;
        this.pending = new Map();
        this.sessionId = null;
        this.ws = null;
    }

    async _connect() {
        this.ws = new WebSocket(`ws://127.0.0.1:${this.port}/`);
        await new Promise((resolve, reject) => {
            this.ws.addEventListener('open', resolve, { once: true });
            this.ws.addEventListener('error', reject, { once: true });
        });
        this.ws.addEventListener('close', () => this._failPending(new Error('lightpanda CDP connection closed')));
        this.ws.addEventListener('error', () => this._failPending(new Error('lightpanda CDP connection error')));
        this.ws.addEventListener('message', event => {
            const msg = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
            if (msg.id && this.pending.has(msg.id)) {
                const { resolve, reject } = this.pending.get(msg.id);
                this.pending.delete(msg.id);
                msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
                return;
            }
            if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
                this.ctx.consoleErrors.push(msg.params.args.map(a => a.value ?? a.description).join(' '));
            } else if (msg.method === 'Runtime.exceptionThrown') {
                const d = msg.params.exceptionDetails;
                this.ctx.pageErrors.push(d?.exception?.description || d?.text || JSON.stringify(d));
            }
        });

        const { targetId } = await this._send('Target.createTarget', { url: 'about:blank' }, null);
        const attach = await this._send('Target.attachToTarget', { targetId, flatten: true }, null);
        this.sessionId = attach.sessionId;
        await this._send('Page.enable');
        await this._send('Runtime.enable');
    }

    _send(method, params = {}, sid = this.sessionId, timeoutMs = 15000) {
        return new Promise((resolve, reject) => {
            const msgId = ++this.id;
            const msg = { id: msgId, method, params };
            if (sid) msg.sessionId = sid;
            const timer = setTimeout(() => {
                this.pending.delete(msgId);
                reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
            }, timeoutMs);
            timer.unref?.();
            this.pending.set(msgId, {
                resolve: v => { clearTimeout(timer); resolve(v); },
                reject: e => { clearTimeout(timer); reject(e); }
            });
            try { this.ws.send(JSON.stringify(msg)); }
            catch (e) { this.pending.delete(msgId); clearTimeout(timer); reject(e); }
        });
    }

    _failPending(err) {
        for (const { reject } of this.pending.values()) reject(err);
        this.pending.clear();
    }

    async goto(url) {
        await this._send('Page.navigate', { url });
        await this.waitFor("document.readyState === 'complete' || document.readyState === 'interactive'", 15000);
    }

    async evaluate(js) {
        const r = await this._send('Runtime.evaluate', {
            expression: js,
            returnByValue: true,
            awaitPromise: true
        });
        if (r.exceptionDetails) {
            throw new Error('evaluate failed: ' + JSON.stringify(r.exceptionDetails).slice(0, 400));
        }
        return r.result ? r.result.value : undefined;
    }

    async click(selector) {
        const found = await this.evaluate(
            `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`
        );
        if (!found) throw new Error('click: no element matches ' + selector);
    }

    async fill(selector, value) {
        const found = await this.evaluate(
            `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`
        );
        if (!found) throw new Error('fill: no element matches ' + selector);
    }

    async waitFor(expr, timeoutMs = 10000) {
        const deadline = Date.now() + timeoutMs;
        let delay = 25;
        while (Date.now() < deadline) {
            try { if (await this.evaluate(expr)) return true; } catch (e) { /* not ready yet */ }
            await sleep(Math.min(delay, Math.max(0, deadline - Date.now())));
            delay = Math.min(delay * 2, 150);
        }
        throw new Error('waitFor timed out after ' + timeoutMs + 'ms: ' + expr);
    }

    async close() {
        try { this.ws?.close(); } catch {}
        this._failPending(new Error('lightpanda page closed'));
        const child = this.child;
        if (!child || child.exitCode !== null) return;
        try { child.kill('SIGTERM'); } catch {}
        // Escalate so a wedged lightpanda can't orphan past the run.
        await Promise.race([
            new Promise(r => child.once('exit', r)),
            sleep(2000).then(() => { try { child.kill('SIGKILL'); } catch {} })
        ]).catch(() => {});
    }
}

/* ================= CDN asset cache ================= */

// The app loads a handful of pinned (SRI) CDN assets on every page boot
// (marked, hljs, lz-string, dexie, the hljs theme css, Google/Material fonts,
// puterStream.js). Every scenario boots a fresh context, so each pays the
// network round trips again. Cache responses on disk keyed by URL and fulfill
// from the cache, which also makes the harnesses fully offline-capable.
// Only known CDN/font hosts are intercepted; api.puter.com and anything else
// passes through untouched. Requires a Playwright route-capable target
// (BrowserContext or Page) — lightpanda has no route interception.
const CDN_CACHE_DIR = process.env.PUTERGPT_CDN_CACHE_DIR
    || path.join(os.homedir(), '.cache', 'putergpt-tools', 'cdn');
// Pinned version URLs never change, but a couple of hosts serve mutable
// content (e.g. the GitHub Pages puterStream.js import). Revalidate after
// a week; on network failure a stale entry is used rather than failing.
const CDN_CACHE_TTL_MS = Number(process.env.PUTERGPT_CDN_CACHE_TTL_MS || 7 * 24 * 3600 * 1000);
const CDN_ROUTE_RE = /^https:\/\/(cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com|unpkg\.com|fonts\.googleapis\.com|fonts\.gstatic\.com|noname-isaidnoname\.github\.io)\//;

// In-memory layer (per process) on top of the disk cache: a pooled run
// boots a dozen+ contexts, so decoding base64 JSON per asset per context
// was pure overhead. Singleflight coalesces concurrent misses for the
// same URL (parallel contexts requesting marked.js at once).
const _cdnMemory = new Map();   // url -> {fetchedAt, status, contentType, body: Buffer}
const _cdnInflight = new Map(); // url -> Promise<entry|null>

async function _cdnLoadFromDisk(url, file) {
    try {
        const raw = JSON.parse(await fs.promises.readFile(file, 'utf8'));
        const entry = { fetchedAt: raw.fetchedAt || 0, status: raw.status, contentType: raw.contentType, headers: raw.headers || {}, body: Buffer.from(raw.body, 'base64') };
        _cdnMemory.set(url, entry);
        return entry;
    } catch { return null; }
}

async function installCdnCache(routeTarget) {
    let usable = true;
    try { fs.mkdirSync(CDN_CACHE_DIR, { recursive: true }); } catch { usable = false; }
    await routeTarget.route(CDN_ROUTE_RE, async route => {
        const url = route.request().url();
        const file = path.join(CDN_CACHE_DIR, crypto.createHash('sha256').update(url).digest('hex') + '.json');
        const fresh = e => e && Date.now() - e.fetchedAt < CDN_CACHE_TTL_MS;
        let stale = _cdnMemory.get(url) || null;
        if (!stale && usable) stale = await _cdnLoadFromDisk(url, file);
        // Fulfill from captured status/headers/body: a singleflight fetch
        // is shared across routes, and a Playwright response object is
        // tied to the request that produced it.
        const fulfillEntry = e => route.fulfill({
            status: e.status,
            contentType: e.contentType,
            headers: e.headers || {},
            body: e.body
        });
        if (fresh(stale)) return fulfillEntry(stale);
        try {
            let p = _cdnInflight.get(url);
            if (!p) {
                p = (async () => {
                    const response = await route.fetch();
                    const body = await response.body();
                    const hdrs = response.headers();
                    const keep = {};
                    for (const k of ['access-control-allow-origin', 'access-control-allow-credentials', 'cache-control', 'content-encoding']) {
                        if (hdrs[k]) keep[k] = hdrs[k];
                    }
                    const entry = {
                        fetchedAt: Date.now(),
                        status: response.status(),
                        contentType: hdrs['content-type'] || 'application/octet-stream',
                        headers: keep,
                        body
                    };
                    if (usable && response.status() >= 200 && response.status() < 300) {
                        _cdnMemory.set(url, entry);
                        // Atomic publish: tmp + rename, so a concurrent
                        // process can never read a half-written entry.
                        const tmp = file + '.tmp' + process.pid;
                        try {
                            await fs.promises.writeFile(tmp, JSON.stringify({ ...entry, body: body.toString('base64') }));
                            await fs.promises.rename(tmp, file);
                        } catch { try { fs.unlinkSync(tmp); } catch {} }
                    }
                    return entry;
                })();
                _cdnInflight.set(url, p);
                p.finally(() => _cdnInflight.delete(url)).catch(() => {});
            }
            return fulfillEntry(await p);
        } catch (e) {
            if (stale) return fulfillEntry(stale);
            // Nothing cached and the network failed — same end result as an
            // unmocked failed request.
            return route.abort('failed');
        }
    });
}

/* ================= Playwright backend ================= */

let _playwright; // undefined = not probed yet; null = not found
function loadPlaywright() {
    if (_playwright !== undefined) return _playwright;
    const errors = [];
    try { return (_playwright = require('playwright')); } catch (e) { errors.push('playwright: ' + e.message); }
    try { return (_playwright = require('playwright-core')); } catch (e) { errors.push('playwright-core: ' + e.message); }
    try {
        const globalRoot = execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim();
        for (const name of ['playwright', 'playwright-core']) {
            const candidate = path.join(globalRoot, name);
            if (fs.existsSync(candidate)) {
                try { return (_playwright = require(candidate)); } catch (e) { errors.push(`${candidate}: ` + e.message); }
            }
        }
    } catch (e) {
        errors.push('npm root -g: ' + e.message);
    }
    return (_playwright = null);
}

// If `chromium.launch()` can't find its browser, scour the ms-playwright
// cache for a usable binary (newest build wins).
function findChromiumExecutable() {
    if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
        return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    }
    const cacheDir = path.join(os.homedir(), '.cache', 'ms-playwright');
    if (!fs.existsSync(cacheDir)) return undefined;

    const candidates = [];
    for (const dir of fs.readdirSync(cacheDir)) {
        const m = dir.match(/^chromium(?:_headless_shell)?-(\d+)$/);
        if (!m) continue;
        const build = parseInt(m[1], 10);
        const sub = dir.startsWith('chromium_headless_shell') ? 'chrome-linux/headless_shell' : 'chrome-linux/chrome';
        const exe = path.join(cacheDir, dir, sub);
        if (fs.existsSync(exe)) candidates.push({ build, exe });
    }
    candidates.sort((a, b) => b.build - a.build);
    return candidates[0]?.exe;
}

async function launchBrowser(pw) {
    try {
        return await pw.chromium.launch();
    } catch (e) {
        const exe = findChromiumExecutable();
        if (!exe) {
            throw new Error(
                e.message +
                '\n\nNo chromium binary found in ' + path.join(os.homedir(), '.cache', 'ms-playwright') +
                '\nRun: playwright install chromium   (or: npx playwright install chromium)'
            );
        }
        console.warn(`[lib] chromium.launch() failed (${String(e.message).split('\n')[0]}); retrying with ${exe}`);
        return pw.chromium.launch({ executablePath: exe });
    }
}

class PlaywrightPage {
    // browser: a launched Chromium. When `owned` is false the browser is
    // shared (Runtime pool) and close() only closes this page's context.
    static async connect(ctx, viewport, sharedBrowser) {
        const pw = loadPlaywright();
        if (!pw) throw new Error('playwright package not found (local, global, or npm root -g). See tools/README.md.');
        const owned = !sharedBrowser;
        const browser = sharedBrowser || await launchBrowser(pw);
        // Reduced motion collapses the app's transitions to ~0 ms (the app
        // honours prefers-reduced-motion), so settle waits resolve at once
        // instead of costing a 250 ms transition per modal open.
        const context = await browser.newContext({ viewport, reducedMotion: 'reduce' });
        await installCdnCache(context);
        const page = new PlaywrightPage(browser, context, ctx, owned);
        page._page = await context.newPage();
        page._bindConsole();
        return page;
    }

    constructor(browser, context, ctx, owned = true) {
        this.browser = browser;
        this.context = context;
        this.ctx = ctx;
        this._owned = owned;
        this._page = null;
        this._consoleBound = false;
    }

    _bindConsole() {
        if (this._consoleBound) return;
        this._consoleBound = true;
        this._page.on('console', m => { if (m.type() === 'error') this.ctx.consoleErrors.push(m.text()); });
        this._page.on('pageerror', e => this.ctx.pageErrors.push(String(e)));
    }

    async goto(url) {
        this._bindConsole();
        await this._page.goto(url, { waitUntil: 'load' });
    }

    async evaluate(js) {
        return this._page.evaluate(js);
    }

    async click(selector) {
        const found = await this._page.evaluate(s => {
            const el = document.querySelector(s);
            if (!el) return false;
            el.click();
            return true;
        }, selector);
        if (!found) throw new Error('click: no element matches ' + selector);
    }

    async fill(selector, value) {
        const found = await this._page.evaluate(([s, v]) => {
            const el = document.querySelector(s);
            if (!el) return false;
            el.value = v;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
        }, [selector, value]);
        if (!found) throw new Error('fill: no element matches ' + selector);
    }

    async waitFor(expr, timeoutMs = 10000) {
        // Native polling (rAF/MutationObserver) instead of a 150 ms
        // evaluate loop — removes both latency and a CDP round-trip per tick.
        try {
            await this._page.waitForFunction(expr, null, { timeout: timeoutMs });
            return true;
        } catch (e) {
            throw new Error('waitFor timed out after ' + timeoutMs + 'ms: ' + expr);
        }
    }

    async shot(name) {
        const p = path.join(this.ctx.screenshotDir, name);
        await this._page.screenshot({ path: p });
        console.log(`  [shot] ${p}`);
    }

    async close() {
        try { await this._page?.close(); } catch {}
        try { await this.context?.close(); } catch {}
        if (this._owned) { try { await this.browser.close(); } catch {} }
    }
}

/* ================= Static file server (zero dependencies) ================= */

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.map': 'application/json; charset=utf-8'
};

function startStaticServer() {
    // Small-app file cache: contents keyed by path, validated by
    // mtime+size. A suite boots the app a dozen times; re-reading the
    // same JS/CSS from disk for every context was pure overhead.
    const cache = new Map();
    return new Promise((resolve, reject) => {
        const server = http.createServer(async (req, res) => {
            let urlPath;
            try { urlPath = decodeURIComponent((req.url || '/').split('?')[0]); }
            catch { res.writeHead(400); res.end('bad request'); return; }
            let filePath = path.normalize(path.join(REPO_ROOT, urlPath));
            if (filePath !== REPO_ROOT && !filePath.startsWith(REPO_ROOT + path.sep)) {
                res.writeHead(403); res.end('forbidden'); return;
            }
            if (urlPath.endsWith('/')) filePath = path.join(filePath, 'index.html');
            try {
                const st = await fs.promises.stat(filePath);
                if (!st.isFile()) throw new Error('not a file');
                const hit = cache.get(filePath);
                let data;
                if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
                    data = hit.data;
                } else {
                    data = await fs.promises.readFile(filePath);
                    cache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, data });
                }
                res.writeHead(200, {
                    'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
                    // Let chromium cache local assets within a context so the
                    // reload-heavy scenarios don't re-download/re-parse them.
                    'Cache-Control': 'public, max-age=60',
                    'Content-Length': data.length
                });
                res.end(req.method === 'HEAD' ? undefined : data);
            } catch {
                res.writeHead(404); res.end('not found');
            }
        });
        server.listen(0, '127.0.0.1', () => {
            resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` });
        });
        server.on('error', reject);
    });
}

/* ================= Test runner ================= */

function detectBackend(requested) {
    const choice = (requested || process.env.BACKEND || '').toLowerCase();
    if (choice && !['auto', 'lightpanda', 'playwright'].includes(choice)) {
        throw new Error(`Unknown backend "${choice}" (expected auto|lightpanda|playwright)`);
    }
    if (choice === 'lightpanda' || choice === 'playwright') return choice;
    return findLightpanda() ? 'lightpanda' : 'playwright';
}

/**
 * Boots the app and runs `fn(page, ctx)`.
 *
 * opts: { backend?, viewport?, baseUrl?, screenshotDir? }
 * ctx:  { baseUrl, backend, screenshotDir, consoleErrors, pageErrors, failures,
 *         check(cond, label), shot(name) }
 * Any console error, page error, or failed check makes the script exit 1.
 */
/* ---- output capture (grouped parallel reporting) ---- */
// When captureOutput is on, suites run concurrently in one process, so
// plain console.* would interleave. Patch console once and route lines
// by AsyncLocalStorage store (the same trick verify-edge-cases uses):
// anything logged inside a suite's async context lands in its buffer.
const _logAls = new AsyncLocalStorage();
let _consolePatched = false;
function installConsoleCapture() {
    if (_consolePatched) return;
    _consolePatched = true;
    for (const level of ['log', 'info', 'warn', 'error']) {
        const orig = console[level].bind(console);
        console[level] = (...args) => {
            const store = _logAls.getStore();
            if (store) store.lines.push(util.format(...args));
            else orig(...args);
        };
    }
}

/* ---- shared runtime (one server + one browser per verify-all run) ---- */
class Runtime {
    constructor(opts = {}) {
        this.baseUrl = opts.baseUrl || null;
        this.server = null;
        this.browser = null;
        this.screenshotDir = opts.screenshotDir || null;
    }
    async ensureServer() {
        if (this.baseUrl) return this.baseUrl;
        const s = await startStaticServer();
        this.server = s.server;
        this.baseUrl = s.baseUrl;
        return this.baseUrl;
    }
    async getBrowser() {
        if (!this.browser) {
            const pw = loadPlaywright();
            if (!pw) throw new Error('playwright package not found (local, global, or npm root -g). See tools/README.md.');
            this.browser = await launchBrowser(pw);
        }
        return this.browser;
    }
    async close() {
        if (this.browser) { try { await this.browser.close(); } catch {} this.browser = null; }
        if (this.server) { this.server.closeAllConnections?.(); await Promise.race([new Promise(r => this.server.close(r)), sleep(3000)]).catch(() => {}); this.server = null; }
    }
}

/** Run fn with console output captured into store.lines (see above). */
async function captureRun(store, fn) {
    installConsoleCapture();
    return _logAls.run(store, fn);
}

function suiteTimeoutMs(opts) {
    const v = opts.timeoutMs ?? ((parseFloat(argValue('timeout') || process.env.VERIFY_TIMEOUT || '') || 180) * 1000);
    return v > 0 ? v : 180000;
}

/**
 * Boots the app and runs `fn(page, ctx)`; returns a result object and
 * never exits the process (run() below is the exiting CLI wrapper).
 *
 * opts: { backend?, viewport?, baseUrl?, screenshotDir?, runtime?,
 *         browser?, captureOutput?, timeoutMs?, shots? }
 * ctx:  { baseUrl, backend, screenshotDir, consoleErrors, pageErrors,
 *         failures, check(cond, label), shot(name) }
 * Any console error, page error, failed check or timeout is a failure.
 */
async function executeSuite(name, opts, fn) {
    if (typeof opts === 'function') { fn = opts; opts = {}; }
    opts = opts || {};
    const started = Date.now();
    const capture = !!opts.captureOutput;
    if (capture) installConsoleCapture();
    const store = { lines: [] };
    const emit = (...a) => { if (capture) store.lines.push(util.format(...a)); else console.log(...a); };
    const emitErr = (...a) => { if (capture) store.lines.push(util.format(...a)); else console.error(...a); };

    const body = async () => {
        const backend = detectBackend(opts.backend || argValue('backend'));
        const screenshotDir = opts.screenshotDir || opts.runtime?.screenshotDir || argValue('screenshot-dir') || process.env.SCREENSHOT_DIR
            || path.join(os.tmpdir(), 'putergpt-tools');
        fs.mkdirSync(screenshotDir, { recursive: true });
        const mode = shotsMode(opts.shots);

        let ownedServer = null;
        let baseUrl = opts.baseUrl || argValue('base-url') || process.env.BASE_URL || opts.runtime?.baseUrl || null;
        if (!baseUrl) {
            if (opts.runtime) baseUrl = await opts.runtime.ensureServer();
            else { const s = await startStaticServer(); ownedServer = s.server; baseUrl = s.baseUrl; }
        }

        emit(`[${name}] backend: ${backend}`);
        emit(`[${name}] base-url: ${baseUrl}`);
        emit(`[${name}] screenshot-dir: ${screenshotDir}`);

        const consoleErrors = [];
        const pageErrors = [];
        const failures = [];
        let page = null;
        let pendingShot = null;
        const ctx = {
            baseUrl,
            backend,
            screenshotDir,
            consoleErrors,
            pageErrors,
            failures,
            check(cond, label) {
                const ok = !!cond;
                emit(`  ${ok ? 'PASS' : 'FAIL'} ${label}`);
                if (!ok) failures.push(label);
            },
            async shot(shotName) {
                if (backend !== 'playwright') {
                    emit(`  [shot] skipped (${shotName}; lightpanda has no graphical screenshots)`);
                    return;
                }
                if (mode === 'off') { emit(`  [shot] skipped (${shotName}; --shots=off)`); return; }
                if (mode === 'all') { await page.shot(shotName); return; }
                pendingShot = shotName; // fail mode: captured below iff the suite fails
            }
        };

        const timeoutMs = suiteTimeoutMs(opts);
        const viewport = opts.viewport || { width: 1280, height: 860 };
        let bootRetried = false;
        while (true) {
            try {
                page = backend === 'lightpanda'
                    ? await LightpandaPage.connect(ctx)
                    : await PlaywrightPage.connect(ctx, viewport, opts.browser || (opts.runtime ? await opts.runtime.getBrowser() : undefined));
                const fnP = Promise.resolve().then(() => fn(page, ctx));
                fnP.catch(() => {}); // a timed-out suite keeps running briefly; swallow its late rejection
                let timer;
                try {
                    await Promise.race([
                        fnP,
                        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`suite timed out after ${timeoutMs}ms`)), timeoutMs); timer.unref?.(); })
                    ]);
                } finally { clearTimeout(timer); }
                break;
            } catch (e) {
                // Boot infrastructure retry (once, Lightpanda only): the
                // page never booted and no check has run yet — typically a
                // transient CDN script load failure (Lightpanda has no
                // route cache). A fresh page + cleared error buffers is a
                // clean slate; anything later failing is a real failure.
                const isBootFailure = backend === 'lightpanda' && !failures.length
                    && /welcome-mode/.test(e.message || '');
                if (isBootFailure && !bootRetried) {
                    bootRetried = true;
                    emit(`[${name}] boot failed (${String(e.message).split('\n')[0]}); retrying once with a fresh page`);
                    try { await page?.close(); } catch {}
                    page = null;
                    consoleErrors.length = 0;
                    pageErrors.length = 0;
                    continue;
                }
                emitErr(`[${name}] FAILED:`, e);
                failures.push(e.message || String(e));
                break;
            }
        }

        if (consoleErrors.length) {
            emitErr(`[${name}] console errors:\n  ` + consoleErrors.join('\n  '));
            failures.push(`${consoleErrors.length} console error(s)`);
        }
        if (pageErrors.length) {
            emitErr(`[${name}] page errors:\n  ` + pageErrors.join('\n  '));
            failures.push(`${pageErrors.length} page error(s)`);
        }

        // fail-mode diagnostic: one screenshot of the state the suite died in
        if (failures.length && pendingShot && backend === 'playwright' && page) {
            try { await page.shot(pendingShot); emit(`  [shot] failure diagnostic: ${pendingShot}`); } catch {}
        }

        try { if (page) await page.close(); } catch {}
        if (ownedServer) {
            ownedServer.closeAllConnections?.();
            await Promise.race([new Promise(r => ownedServer.close(r)), sleep(3000)]).catch(() => {});
        }
        const code = failures.length ? 1 : 0;
        emit(code === 0 ? `[${name}] PASS` : `[${name}] FAIL (${failures.length} problem(s))`);
        return { name, code, failures, consoleErrors, pageErrors, ms: Date.now() - started };
    };

    const result = capture ? await _logAls.run(store, body) : await body();
    result.output = store.lines.join('\n');
    result.ms = Date.now() - started;
    return result;
}

/** Standalone harness entry point: executeSuite + process.exit(code). */
async function run(name, opts, fn) {
    const result = await executeSuite(name, opts, fn);
    process.exit(result.code);
}

/** Wait for the app to finish booting (see AGENTS.md, Verification). */
async function waitForBoot(page) {
    await page.waitFor("document.getElementById('main') && document.getElementById('main').classList.contains('welcome-mode')", 20000);
}

async function openSettings(page) {
    await page.click('button.settings-row');
    await page.waitFor("document.getElementById('settings-modal').classList.contains('active')");
    // Wait for the open transition itself rather than a fixed sleep;
    // Lightpanda has no reliable computed opacity, so fall back briefly.
    try {
        await page.waitFor("(()=>{const m=document.getElementById('settings-modal');return m&&Number(getComputedStyle(m).opacity)>0.99})()", 3000);
    } catch { await sleep(150); }
}

/** Wait until an element's open-transition opacity settles (or fall back). */
async function waitSettled(page, selector, timeoutMs = 3000) {
    try {
        await page.waitFor(`(()=>{const m=document.querySelector(${JSON.stringify(selector)});return m&&Number(getComputedStyle(m).opacity)>0.99})()`, timeoutMs);
    } catch { await sleep(150); }
}

module.exports = { REPO_ROOT, run, executeSuite, Runtime, captureRun, parseArgs, argValue, hasFlag, shotsMode, detectBackend, waitForBoot, openSettings, waitSettled, sleep, startStaticServer, loadPlaywright, launchBrowser, installCdnCache };
