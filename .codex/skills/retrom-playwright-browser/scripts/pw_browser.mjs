#!/usr/bin/env node
/**
 * Universal GPU-accelerated Playwright Chromium launcher, telemetry, FPS & capture helper.
 *
 * Dual-mode:
 *   1) Reusable ESM library:
 *        import { launchBrowser, attachTelemetry, measureFps, captureTarget } from '.../pw_browser.mjs';
 *   2) Standalone CLI:
 *        node pw_browser.mjs probe [--gpu auto|egl|vulkan|none]
 *        node pw_browser.mjs inspect --url <url> [--out <png>] [--selector <css>] [--fps-ms 2000]
 *        node pw_browser.mjs benchmark --url <url> [--modes egl,swiftshader] [--duration-ms 3000]
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKSPACE_ROOT = path.resolve(__dirname, '../../../..');

const VALID_GPU_MODES = new Set(['auto', 'egl', 'vulkan', 'none', 'swiftshader']);
const SOFTWARE_RENDERER_RE = /swiftshader|llvmpipe|softpipe|software|basic render/i;
const CLK_TCK = 100; // Linux USER_HZ is 100 on x86_64/arm64.

export function detectHostDri(devicePath = '/dev/dri/renderD128') {
  try {
    fs.accessSync(devicePath, fs.constants.R_OK | fs.constants.W_OK);
    return { available: true, device: devicePath };
  } catch (err) {
    return {
      available: false,
      device: devicePath,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export function normalizeGpuMode(requested = process.env.RETROM_PW_GPU || 'auto') {
  const raw = String(requested || 'auto').trim().toLowerCase();
  if (!VALID_GPU_MODES.has(raw)) {
    throw new Error(`Invalid gpu mode "${requested}". Expected one of: auto, egl, vulkan, none, swiftshader`);
  }
  return raw === 'none' ? 'swiftshader' : raw;
}

export function resolveGpuPlan(requested = process.env.RETROM_PW_GPU || 'auto', options = {}) {
  const mode = normalizeGpuMode(requested);
  const dri = options.dri ?? detectHostDri(options.driDevice);

  if (mode === 'swiftshader') {
    return { requested: mode, dri, candidates: ['swiftshader'], strict: false };
  }
  if (mode === 'auto') {
    return {
      requested: mode,
      dri,
      candidates: dri.available ? ['egl', 'swiftshader'] : ['swiftshader'],
      strict: false,
    };
  }
  // Explicit hardware mode ('egl' or 'vulkan')
  return {
    requested: mode,
    dri,
    candidates: options.allowFallback ? [mode, 'swiftshader'] : [mode],
    strict: !options.allowFallback,
  };
}

export function buildChromiumArgs(mode, options = {}) {
  const normalized = normalizeGpuMode(mode);
  const args = [
    '--autoplay-policy=no-user-gesture-required',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
  ];

  if (normalized === 'egl') {
    args.push(
      '--ignore-gpu-blocklist',
      '--use-gl=angle',
      '--use-angle=gl-egl',
      '--enable-webgl',
    );
  } else if (normalized === 'vulkan') {
    args.push(
      '--ignore-gpu-blocklist',
      '--use-gl=angle',
      '--use-angle=vulkan',
      '--enable-features=Vulkan',
      '--enable-webgl',
    );
  } else {
    args.push(
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
    );
  }

  if (options.noSandbox) {
    args.push('--no-sandbox');
  }

  const extra = Array.isArray(options.extraArgs) ? options.extraArgs : [];
  const merged = [...args, ...extra];

  // Deduplicate exact flags while keeping the last occurrence (caller overrides win).
  const seen = new Set();
  const deduped = [];
  for (let i = merged.length - 1; i >= 0; i -= 1) {
    const flag = merged[i];
    if (!seen.has(flag)) {
      seen.add(flag);
      deduped.unshift(flag);
    }
  }
  return deduped;
}

export function parseViewport(spec = '1280x720') {
  const m = /^(\d+)x(\d+)$/i.exec(String(spec).trim());
  if (!m) {
    throw new Error(`Invalid viewport "${spec}". Expected WIDTHxHEIGHT (e.g. 1280x720).`);
  }
  const width = Number(m[1]);
  const height = Number(m[2]);
  if (width < 160 || height < 120 || width > 7680 || height > 4320) {
    throw new Error(`Viewport out of supported range: ${width}x${height}`);
  }
  return { width, height };
}

function collectAncestorNodeModules(startDir) {
  const dirs = [];
  let cur = path.resolve(startDir);
  while (true) {
    dirs.push(path.join(cur, 'node_modules'));
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return dirs;
}

function safeReaddir(dirPath) {
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

export function resolvePlaywrightPath(options = {}) {
  const explicit = options.playwrightPath || process.env.RETROM_PLAYWRIGHT_PATH;
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Playwright path not found: ${resolved}`);
    }
    return resolved;
  }

  const pkgNames = ['playwright-core', 'playwright'];
  const candidateNodeModules = [
    ...collectAncestorNodeModules(options.cwd || process.cwd()),
    path.join(WORKSPACE_ROOT, 'project/retrom/web/node_modules'),
    path.join(WORKSPACE_ROOT, 'project/retrom-runtime/node_modules'),
  ];

  // Also scan project/retrom-core/* and .worktree/*/project/*
  for (const entry of safeReaddir(path.join(WORKSPACE_ROOT, 'project/retrom-core'))) {
    if (entry.isDirectory()) {
      candidateNodeModules.push(path.join(WORKSPACE_ROOT, 'project/retrom-core', entry.name, 'node_modules'));
    }
  }
  for (const pfb of safeReaddir(path.join(WORKSPACE_ROOT, '.worktree'))) {
    if (!pfb.isDirectory()) continue;
    candidateNodeModules.push(
      path.join(WORKSPACE_ROOT, '.worktree', pfb.name, 'project/retrom/web/node_modules'),
      path.join(WORKSPACE_ROOT, '.worktree', pfb.name, 'project/retrom-runtime/node_modules'),
    );
  }

  for (const nm of candidateNodeModules) {
    for (const pkg of pkgNames) {
      const candidate = path.join(nm, pkg);
      if (fs.existsSync(path.join(candidate, 'package.json'))) {
        return candidate;
      }
    }
  }

  throw new Error(
    'Unable to locate playwright or playwright-core in workspace node_modules. ' +
    'Set RETROM_PLAYWRIGHT_PATH or install Playwright in a workspace project.',
  );
}

export function loadPlaywright(options = {}) {
  const pkgDir = resolvePlaywrightPath(options);
  const req = createRequire(import.meta.url);
  const mod = req(pkgDir);
  if (!mod?.chromium) {
    throw new Error(`Loaded module at ${pkgDir} does not export chromium`);
  }
  return { playwright: mod, playwrightPath: pkgDir };
}

export function findCachedChromium(cacheRoot = path.join(os.homedir(), '.cache/ms-playwright')) {
  const entries = safeReaddir(cacheRoot)
    .filter((e) => e.isDirectory() && /^chromium-\d+$/.test(e.name))
    .map((e) => ({
      rev: Number(e.name.slice('chromium-'.length)),
      dir: path.join(cacheRoot, e.name),
    }))
    .sort((a, b) => b.rev - a.rev);

  for (const { dir } of entries) {
    for (const sub of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
      const bin = path.join(dir, sub);
      if (fs.existsSync(bin)) return bin;
    }
  }
  return null;
}

export function resolveChromiumExecutable(chromium, explicitPath) {
  const override = explicitPath || process.env.RETROM_CHROME_EXECUTABLE;
  if (override) {
    if (!fs.existsSync(override)) {
      throw new Error(`Chromium executable not found: ${override}`);
    }
    return override;
  }

  try {
    const pwDefault = chromium?.executablePath?.();
    if (pwDefault && fs.existsSync(pwDefault)) {
      return pwDefault;
    }
  } catch {
    // Fall through to cache/system discovery.
  }

  const cached = findCachedChromium();
  if (cached) return cached;

  for (const sysBin of [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ]) {
    if (fs.existsSync(sysBin)) return sysBin;
  }
  return undefined;
}

export async function probeWebGL(page) {
  return page.evaluate(() => {
    const canvas = document.createElement('canvas');
    let api = 'webgl2';
    let gl = canvas.getContext('webgl2');
    if (!gl) {
      api = 'webgl';
      gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
    }
    if (!gl) {
      return { ok: false, api: null, vendor: null, renderer: null, isSoftware: true };
    }
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const vendor = ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
    const renderer = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    const isSoftware = /swiftshader|llvmpipe|softpipe|software|basic render/i.test(String(renderer || ''));
    return { ok: true, api, vendor: String(vendor || ''), renderer: String(renderer || ''), isSoftware };
  });
}

function registerSignalCleanup(browser) {
  let cleaned = false;
  const handler = async (sig) => {
    if (cleaned) return;
    cleaned = true;
    try {
      await browser.close();
    } catch {
      // Ignore errors during forced teardown.
    }
    process.exit(sig === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', handler);
  process.once('SIGTERM', handler);
  return () => {
    cleaned = true;
    process.removeListener('SIGINT', handler);
    process.removeListener('SIGTERM', handler);
  };
}

export async function launchBrowser(options = {}) {
  const {
    gpu = process.env.RETROM_PW_GPU || 'auto',
    headless = true,
    executablePath: explicitExec,
    playwrightPath,
    extraArgs = [],
    noSandbox = false,
    allowFallback = false,
    verifyGpu = true,
    autoCloseOnSignal = true,
    driDevice = '/dev/dri/renderD128',
    launchOptions = {},
  } = options;

  const { playwright, playwrightPath: resolvedPwPath } = loadPlaywright({ playwrightPath });
  const { chromium } = playwright;
  const executablePath = resolveChromiumExecutable(chromium, explicitExec);
  const plan = resolveGpuPlan(gpu, { driDevice, allowFallback });

  if (plan.strict && !plan.dri.available) {
    throw new Error(
      `Strict GPU mode "${plan.requested}" requested, but ${plan.dri.device} is not readable/writable (${plan.dri.reason}).`,
    );
  }

  let lastError = null;
  let fallbackReason = null;

  for (let i = 0; i < plan.candidates.length; i += 1) {
    const mode = plan.candidates[i];
    const hasNext = i + 1 < plan.candidates.length;
    const sessionId = crypto.randomUUID();
    const args = buildChromiumArgs(mode, {
      extraArgs: [...extraArgs, `--retrom-pw-session=${sessionId}`],
      noSandbox,
    });

    let browser = null;
    try {
      browser = await chromium.launch({
        headless,
        ...(executablePath ? { executablePath } : {}),
        ...launchOptions,
        args,
      });
      browser._retromSessionId = sessionId;

      let webgl = null;
      if (verifyGpu) {
        const probeCtx = await browser.newContext();
        try {
          const probePage = await probeCtx.newPage();
          webgl = await probeWebGL(probePage);
        } finally {
          await probeCtx.close();
        }

        if (mode !== 'swiftshader' && (!webgl.ok || webgl.isSoftware)) {
          const reason = !webgl.ok
            ? `WebGL context creation failed under mode "${mode}"`
            : `Mode "${mode}" silently fell back to software renderer: ${webgl.renderer}`;
          await browser.close();
          browser = null;
          if (hasNext) {
            fallbackReason = reason;
            continue;
          }
          if (plan.strict) {
            throw new Error(reason);
          }
        }
      }

      const hardwareAccelerated = webgl
        ? Boolean(webgl.ok && !webgl.isSoftware)
        : mode !== 'swiftshader';

      const detachSignals = autoCloseOnSignal ? registerSignalCleanup(browser) : () => {};
      let closed = false;
      const close = async () => {
        if (closed) return;
        closed = true;
        detachSignals();
        await browser.close();
      };
      browser.once('disconnected', () => {
        closed = true;
        detachSignals();
      });

      return {
        browser,
        sessionId,
        gpuMode: mode,
        requestedGpu: plan.requested,
        hardwareAccelerated,
        fallbackReason,
        dri: plan.dri,
        webgl,
        executablePath: executablePath || null,
        playwrightPath: resolvedPwPath,
        args,
        close,
      };
    } catch (err) {
      if (browser) {
        try {
          await browser.close();
        } catch {
          // Ignore close error during retry.
        }
      }
      lastError = err;
      if (hasNext) {
        fallbackReason = err instanceof Error ? err.message : String(err);
        continue;
      }
      throw err;
    }
  }

  throw lastError || new Error('Failed to launch Chromium');
}

export function attachTelemetry(page) {
  const state = {
    consoleErrors: [],
    consoleWarnings: [],
    pageErrors: [],
    requestFailed: [],
    httpErrors: [],
  };

  const onConsole = (msg) => {
    const type = msg.type();
    if (type === 'error') {
      state.consoleErrors.push({ ts: Date.now(), text: msg.text() });
    } else if (type === 'warning') {
      state.consoleWarnings.push({ ts: Date.now(), text: msg.text() });
    }
  };
  const onPageError = (err) => {
    state.pageErrors.push({ ts: Date.now(), text: err instanceof Error ? err.message : String(err) });
  };
  const onRequestFailed = (req) => {
    state.requestFailed.push({
      ts: Date.now(),
      url: req.url(),
      method: req.method(),
      failure: req.failure()?.errorText || 'unknown',
    });
  };
  const onResponse = (res) => {
    if (res.status() >= 400) {
      state.httpErrors.push({ ts: Date.now(), status: res.status(), url: res.url() });
    }
  };

  page.on('console', onConsole);
  page.on('pageerror', onPageError);
  page.on('requestfailed', onRequestFailed);
  page.on('response', onResponse);

  return {
    getSummary() {
      return {
        consoleErrorCount: state.consoleErrors.length,
        consoleWarningCount: state.consoleWarnings.length,
        pageErrorCount: state.pageErrors.length,
        requestFailedCount: state.requestFailed.length,
        httpErrorCount: state.httpErrors.length,
        consoleErrors: [...state.consoleErrors],
        consoleWarnings: [...state.consoleWarnings],
        pageErrors: [...state.pageErrors],
        requestFailed: [...state.requestFailed],
        httpErrors: [...state.httpErrors],
      };
    },
    reset() {
      state.consoleErrors.length = 0;
      state.consoleWarnings.length = 0;
      state.pageErrors.length = 0;
      state.requestFailed.length = 0;
      state.httpErrors.length = 0;
    },
    detach() {
      page.off('console', onConsole);
      page.off('pageerror', onPageError);
      page.off('requestfailed', onRequestFailed);
      page.off('response', onResponse);
    },
  };
}

export async function measureFps(page, durationMs = 2000) {
  const clamped = Math.max(200, Number(durationMs) || 2000);
  return page.evaluate((ms) => new Promise((resolve) => {
    const deltas = [];
    let start = 0;
    let last = 0;
    function step(now) {
      if (!start) {
        start = now;
        last = now;
      } else {
        deltas.push(now - last);
        last = now;
      }
      if (now - start >= ms) {
        const totalMs = Math.max(1, now - start);
        const sorted = [...deltas].sort((a, b) => a - b);
        const pick = (q) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] : 0;
        const avg = deltas.length ? deltas.reduce((a, b) => a + b, 0) / deltas.length : 0;
        resolve({
          durationMs: Math.round(totalMs * 10) / 10,
          frames: deltas.length,
          fps: Math.round((deltas.length / (totalMs / 1000)) * 100) / 100,
          frameTimeMs: {
            avg: Math.round(avg * 100) / 100,
            p50: Math.round(pick(0.5) * 100) / 100,
            p95: Math.round(pick(0.95) * 100) / 100,
            max: Math.round((sorted.length ? sorted[sorted.length - 1] : 0) * 100) / 100,
          },
        });
        return;
      }
      requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
  }), clamped);
}

export async function captureTarget(page, outPath, options = {}) {
  const absOut = path.resolve(outPath);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });

  if (options.selector) {
    const loc = page.locator(options.selector).first();
    await loc.waitFor({ state: 'visible', timeout: options.timeout ?? 10000 });
    const box = await loc.boundingBox();
    if (!box || box.width < 1 || box.height < 1) {
      throw new Error(`Target selector "${options.selector}" has empty bounding box`);
    }
    const clip = {
      x: Math.max(0, Math.floor(box.x)),
      y: Math.max(0, Math.floor(box.y)),
      width: Math.max(1, Math.round(box.width)),
      height: Math.max(1, Math.round(box.height)),
    };
    await page.screenshot({ path: absOut, clip });
    return { outPath: absOut, selector: options.selector, clip };
  }

  await page.screenshot({ path: absOut, fullPage: Boolean(options.fullPage) });
  const vp = page.viewportSize();
  return { outPath: absOut, selector: null, viewport: vp };
}

function readProcessTreeTicks(rootPid) {
  if (!rootPid || process.platform !== 'linux') return null;
  const ppidMap = new Map();
  const tickMap = new Map();
  for (const entry of safeReaddir('/proc')) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    const pid = Number(entry.name);
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const rp = stat.lastIndexOf(')');
      if (rp === -1) continue;
      const fields = stat.slice(rp + 2).split(' ');
      const ppid = Number(fields[1]);
      const utime = Number(fields[11]);
      const stime = Number(fields[12]);
      ppidMap.set(pid, ppid);
      tickMap.set(pid, utime + stime);
    } catch {
      // Process exited between readdir and read.
    }
  }

  // BFS from rootPid
  const tree = new Set([rootPid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [pid, ppid] of ppidMap.entries()) {
      if (!tree.has(pid) && tree.has(ppid)) {
        tree.add(pid);
        changed = true;
      }
    }
  }

  let totalTicks = 0;
  for (const pid of tree) {
    totalTicks += tickMap.get(pid) || 0;
  }
  return { processCount: tree.size, totalTicks };
}

function findBrowserRootPidBySession(sessionId) {
  if (!sessionId || process.platform !== 'linux') return null;
  const marker = `--retrom-pw-session=${sessionId}`;
  const matched = new Map();
  for (const entry of safeReaddir('/proc')) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    const pid = Number(entry.name);
    try {
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      if (!cmdline.includes(marker)) continue;
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const rp = stat.lastIndexOf(')');
      if (rp === -1) continue;
      const ppid = Number(stat.slice(rp + 2).split(' ')[1]);
      matched.set(pid, ppid);
    } catch {
      // Ignore vanished processes.
    }
  }
  // Pick the ancestor-most process tagged with this session marker.
  for (const [pid, ppid] of matched.entries()) {
    if (!matched.has(ppid)) return pid;
  }
  return matched.size ? matched.keys().next().value : null;
}

function getBrowserPid(browserOrSession) {
  const browser = browserOrSession?.browser || browserOrSession;
  try {
    const direct = browser?.process?.()?.pid ?? null;
    if (direct) return direct;
  } catch {
    // Playwright's Browser does not expose process() in launch() mode.
  }
  const sid = browserOrSession?.sessionId || browser?._retromSessionId;
  return findBrowserRootPidBySession(sid);
}

export async function measureBrowserCpuDuring(browserOrSession, asyncWork) {
  const pid = getBrowserPid(browserOrSession);
  const before = pid ? readProcessTreeTicks(pid) : null;
  const t0 = performance.now();
  const result = await asyncWork();
  const t1 = performance.now();
  const after = pid ? readProcessTreeTicks(pid) : null;

  const wallSec = Math.max(0.001, (t1 - t0) / 1000);
  let browserCpuPct = null;
  if (before && after && after.totalTicks >= before.totalTicks) {
    const cpuSec = (after.totalTicks - before.totalTicks) / CLK_TCK;
    browserCpuPct = Math.round((cpuSec / wallSec) * 10000) / 100;
  }

  return {
    result,
    wallMs: Math.round((t1 - t0) * 10) / 10,
    browserPid: pid,
    browserProcessCount: after?.processCount ?? null,
    browserCpuPct,
  };
}

// ----------------------- CLI -----------------------

function parseCliArgs(argv) {
  const args = argv.slice(2);
  const cmd = args[0];
  const flags = {};
  for (let i = 1; i < args.length; i += 1) {
    const tok = args[i];
    if (!tok.startsWith('--')) {
      throw new Error(`Unexpected positional argument: ${tok}`);
    }
    const key = tok.slice(2);
    const next = args[i + 1];
    if (next === undefined || next.startsWith('--')) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return { cmd, flags };
}

function printUsage() {
  console.log(`Usage:
  node pw_browser.mjs probe [--gpu auto|egl|vulkan|none] [--executable-path <path>] [--no-sandbox]
  node pw_browser.mjs inspect --url <url> [--out <png>] [--selector <css>] [--wait-selector <css>]
                              [--wait-ms 2000] [--viewport 1280x720] [--fps-ms 0] [--full-page]
                              [--storage-state <json>] [--gpu auto|egl|vulkan|none] [--no-sandbox]
  node pw_browser.mjs benchmark --url <url> [--modes egl,swiftshader] [--wait-ms 2000]
                                [--duration-ms 3000] [--viewport 1280x720] [--out-dir <dir>] [--no-sandbox]`);
}

async function cliProbe(flags) {
  const session = await launchBrowser({
    gpu: flags.gpu || 'auto',
    executablePath: flags['executable-path'],
    noSandbox: Boolean(flags['no-sandbox']),
    verifyGpu: true,
  });
  try {
    console.log(JSON.stringify({
      requestedGpu: session.requestedGpu,
      gpuMode: session.gpuMode,
      hardwareAccelerated: session.hardwareAccelerated,
      fallbackReason: session.fallbackReason,
      dri: session.dri,
      webgl: session.webgl,
      executablePath: session.executablePath,
      playwrightPath: session.playwrightPath,
      args: session.args,
    }, null, 2));
  } finally {
    await session.close();
  }
}

async function cliInspect(flags) {
  if (!flags.url) throw new Error('--url is required for inspect');
  const viewport = parseViewport(flags.viewport || '1280x720');
  const waitMs = Number(flags['wait-ms'] ?? 2000);
  const fpsMs = Number(flags['fps-ms'] ?? 0);

  const session = await launchBrowser({
    gpu: flags.gpu || 'auto',
    executablePath: flags['executable-path'],
    noSandbox: Boolean(flags['no-sandbox']),
    verifyGpu: true,
  });

  try {
    const ctxOpts = { viewport };
    if (flags['storage-state']) ctxOpts.storageState = path.resolve(flags['storage-state']);
    const context = await session.browser.newContext(ctxOpts);
    const page = await context.newPage();
    const telemetry = attachTelemetry(page);

    await page.goto(flags.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    if (flags['wait-selector']) {
      await page.locator(flags['wait-selector']).first().waitFor({ state: 'visible', timeout: 15000 });
    }
    if (waitMs > 0) {
      await page.waitForTimeout(waitMs);
    }

    let fps = null;
    let cpu = null;
    if (fpsMs > 0) {
      const m = await measureBrowserCpuDuring(session.browser, () => measureFps(page, fpsMs));
      fps = m.result;
      cpu = { browserCpuPct: m.browserCpuPct, browserProcessCount: m.browserProcessCount };
    }

    let capture = null;
    if (flags.out) {
      capture = await captureTarget(page, flags.out, {
        selector: flags.selector,
        fullPage: Boolean(flags['full-page']),
      });
    }

    const title = await page.title();
    console.log(JSON.stringify({
      url: page.url(),
      title,
      gpuMode: session.gpuMode,
      hardwareAccelerated: session.hardwareAccelerated,
      webgl: session.webgl,
      fps,
      cpu,
      capture,
      telemetry: telemetry.getSummary(),
    }, null, 2));
  } finally {
    await session.close();
  }
}

async function cliBenchmark(flags) {
  if (!flags.url) throw new Error('--url is required for benchmark');
  const viewport = parseViewport(flags.viewport || '1280x720');
  const waitMs = Number(flags['wait-ms'] ?? 2000);
  const durationMs = Number(flags['duration-ms'] ?? 3000);
  const modes = String(flags.modes || 'egl,swiftshader')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const results = [];
  for (const mode of modes) {
    const session = await launchBrowser({
      gpu: mode,
      executablePath: flags['executable-path'],
      noSandbox: Boolean(flags['no-sandbox']),
      verifyGpu: true,
    });
    try {
      const context = await session.browser.newContext({ viewport });
      const page = await context.newPage();
      const telemetry = attachTelemetry(page);

      await page.goto(flags.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      if (flags['wait-selector']) {
        await page.locator(flags['wait-selector']).first().waitFor({ state: 'visible', timeout: 15000 });
      }
      if (waitMs > 0) {
        await page.waitForTimeout(waitMs);
      }

      const measured = await measureBrowserCpuDuring(session.browser, () => measureFps(page, durationMs));
      let capture = null;
      if (flags['out-dir']) {
        const outPath = path.join(path.resolve(flags['out-dir']), `bench-${session.gpuMode}.png`);
        capture = await captureTarget(page, outPath, { selector: flags.selector });
      }

      const summary = telemetry.getSummary();
      results.push({
        requestedGpu: mode,
        gpuMode: session.gpuMode,
        hardwareAccelerated: session.hardwareAccelerated,
        renderer: session.webgl?.renderer || null,
        fps: measured.result,
        browserCpuPct: measured.browserCpuPct,
        browserProcessCount: measured.browserProcessCount,
        consoleErrorCount: summary.consoleErrorCount,
        pageErrorCount: summary.pageErrorCount,
        capture,
      });
    } finally {
      await session.close();
    }
  }

  console.log(JSON.stringify({ url: flags.url, viewport, durationMs, results }, null, 2));
}

async function main() {
  const { cmd, flags } = parseCliArgs(process.argv);
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    printUsage();
    return;
  }
  if (cmd === 'probe') {
    await cliProbe(flags);
  } else if (cmd === 'inspect') {
    await cliInspect(flags);
  } else if (cmd === 'benchmark') {
    await cliBenchmark(flags);
  } else {
    throw new Error(`Unknown command: ${cmd}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
