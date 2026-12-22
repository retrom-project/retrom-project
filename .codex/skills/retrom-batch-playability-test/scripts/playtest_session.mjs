#!/usr/bin/env node
/**
 * Retrom Cross-Core Batch Playability Test Session Daemon & ESM Library.
 *
 * Uses retrom-playwright-browser (GPU-accelerated Chromium, safe for concurrent workers)
 * and converts captured PNG screenshots to quality-90 WebP for compact visual inspection.
 *
 * Usage:
 *   node playtest_session.mjs --session /tmp/retrom_w1.json \
 *     --base-url http://<pfb-id>.localhost:3000 --user <user> --pass <pass> \
 *     [--core <coreId>] [--gpu auto|egl|vulkan|none] [--viewport 1280x720] \
 *     [--log-prefix "[kirikiri2],[game-save],..."] [--log-all]
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  launchBrowser,
  attachTelemetry,
  parseViewport,
} from '../../retrom-playwright-browser/scripts/pw_browser.mjs';
import {
  buildInitProbeScript,
  buildGpuTelemetry,
  classifyGpuValidationWarning,
  aggregateLongTaskSnapshots,
  computeLongTaskDelta,
  aggregateAudioSnapshots,
  summarizeLatencies,
  evaluateStressClickSamples,
  computeVisualAuditFromRgba,
  parseShotSpecs,
  classifyTriageResult,
} from './probe_helpers.mjs';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);

const DEFAULT_LOG_PREFIXES = [
  '[kirikiri2]', '[game-save]', 'KIRIKIRI_', 'TVP', 'TJS',
  '[ethornell]', '[bgi]', '[wolf]', '[renpy]', '[artemis]',
  '[catsystem2]', '[shiina]', '[softpal]', '[tyrano]', '[rpgmaker]',
  '[retrom]', '[runtime]',
];
const IDLE_TIMEOUT_MS = 20 * 60 * 1000;

function printHelp() {
  console.log(`Retrom Cross-Core Playability Test Session Daemon

Usage:
  node ${path.basename(__filename)} [options]

Options:
  --session <path>       Session metadata JSON file (default: /tmp/retrom_playtest_session.json)
  --base-url <url>       Retrom PFB base URL (or env RETROM_PFB_URL)
  --user <username>      Retrom login username (or env RETROM_USER)
  --pass <password>      Retrom login password (or env RETROM_PASS)
  --core <coreId>        Default coreId for POST /api/v1/runs (optional; omit to use directory default)
  --gpu <mode>           auto | egl | vulkan | none (default: auto / RETROM_PW_GPU)
  --viewport <WxH>       Browser viewport (default: 1280x720)
  --log-prefix <csv>     Comma-separated console substrings to capture across all log levels
  --log-all              Capture all console debug/log/info messages (capped)
  --idle-ms <ms>         Auto-shutdown idle timeout in ms (default: 1200000)
  -h, --help             Show this help message
`);
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '-h' || token === '--help') {
      args.help = true;
    } else if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i += 1;
      }
    }
  }
  return args;
}

function resolveWebpConverter() {
  const candidates = [
    process.env.RETROM_WEBP_CONVERTER,
    path.join(os.homedir(), '.gemini/config/plugins/migrated-settings/skills/screenshot-webp/scripts/convert_screenshot.py'),
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

async function convertPngToWebp(pngPath) {
  const absPng = path.resolve(pngPath);
  const converter = resolveWebpConverter();
  if (converter) {
    try {
      const { stdout } = await execFileAsync('python3', [converter, absPng], {
        timeout: 30_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      const parsed = JSON.parse(stdout);
      if (Array.isArray(parsed) && parsed[0] && parsed[0].preferred_path) {
        return parsed[0];
      }
    } catch {
      // Fall through to direct ImageMagick or PNG fallback.
    }
  }

  const webpPath = absPng.replace(/\.png$/i, '.webp');
  const origBytes = fs.statSync(absPng).size;
  try {
    await execFileAsync(
      'magick',
      [absPng, '-background', 'white', '-alpha', 'remove', '-alpha', 'off', '-colorspace', 'sRGB', '-strip',
        '-define', 'webp:lossless=false', '-quality', '90', webpPath],
      { timeout: 30_000 },
    );
    const webpBytes = fs.statSync(webpPath).size;
    return {
      source_path: absPng,
      webp_path: webpPath,
      preferred_path: webpBytes > 0 && webpBytes < origBytes ? webpPath : absPng,
      original_bytes: origBytes,
      webp_bytes: webpBytes,
      quality: 90,
    };
  } catch {
    return {
      source_path: absPng,
      webp_path: null,
      preferred_path: absPng,
      original_bytes: origBytes,
      webp_bytes: null,
      quality: null,
    };
  }
}

async function analyzeImageLuma(pngPath) {
  try {
    const { stdout } = await execFileAsync(
      'magick',
      [pngPath, '-colorspace', 'Gray', '-format', '%w %h %[fx:mean] %[fx:standard_deviation]', 'info:'],
      { timeout: 10_000 },
    );
    const [wStr, hStr, meanStr, stdStr] = stdout.trim().split(/\s+/);
    const mean = Number(meanStr);
    const std = Number(stdStr);
    return {
      width: Number(wStr) || null,
      height: Number(hStr) || null,
      luma_mean: Number.isFinite(mean) ? Math.round(mean * 10000) / 10000 : null,
      luma_std: Number.isFinite(std) ? Math.round(std * 10000) / 10000 : null,
      // Treat near-zero mean (< 0.005) as black even if a tiny top-center Retrom HUD grab pill raises std slightly.
      is_black_screen: Number.isFinite(mean) && Number.isFinite(std)
        ? (mean < 0.005 || (mean < 0.008 && std < 0.008))
        : null,
      is_uniform_screen: Number.isFinite(std) ? std < 0.005 : null,
    };
  } catch {
    return { width: null, height: null, luma_mean: null, luma_std: null, is_black_screen: null, is_uniform_screen: null };
  }
}

function classifyEngineLog(text) {
  const t = String(text || '');
  if (/SCRIPT_EXCEPTION|ScriptException|TJSException|Unhandled exception|RuntimeError|abort\(/i.test(t)) return 'script_or_runtime_exception';
  if (/patch|overlay|_resourceOverlayFiles|addAutoPath|\.xp3|translation/i.test(t)) return 'patch_or_overlay';
  if (/font|glyph|freetype|ttf|otf|tft|woff/i.test(t)) return 'font';
  if (/plugin|link\(|dll|tpm|cannot load|not found|unsupported|missing/i.test(t)) return 'plugin_or_missing';
  if (/save|bookmark|savedata|onGameSave|checkpoint|storage/i.test(t)) return 'save';
  if (/Engine mode|Embedded arguments|startupFrom|initialized|mounted/i.test(t)) return 'boot';
  return 'general';
}

export class PlaytestHarness {
  constructor(options = {}) {
    this.baseUrl = String(options.baseUrl || '').replace(/\/+$/, '');
    this.username = options.username || '';
    this.password = options.password || '';
    this.defaultCoreId = options.coreId || '';
    this.gpu = options.gpu || process.env.RETROM_PW_GPU || 'auto';
    this.viewport = typeof options.viewport === 'string'
      ? parseViewport(options.viewport)
      : (options.viewport || { width: 1280, height: 720 });
    this.logAll = Boolean(options.logAll);
    this.logPrefixes = Array.isArray(options.logPrefixes) && options.logPrefixes.length
      ? options.logPrefixes
      : DEFAULT_LOG_PREFIXES;

    this.session = null;
    this.context = null;
    this.apiPage = null;
    this.page = null;
    this.telemetry = null;
    this.loggedIn = false;
    this.csrfToken = '';

    this.currentRunId = null;
    this.currentGameId = null;
    this.currentPurpose = 'review';
    this.currentCoreId = this.defaultCoreId;
    this.currentOutDir = null;
    this.dialogMode = 'accept';

    this.engineLogs = [];
    this.engineHighlights = [];
    this.consoleErrorMap = new Map();
    this.consoleWarnMap = new Map();
    this.consoleErrorSamples = [];
    this.consoleWarnSamples = [];
    this.gpuValidationWarnMap = new Map();
    this.lastBootProbe = null;
    this.dialogs = [];
    this.saveApiEvents = [];
    this.shotCounter = 0;
  }

  async init() {
    this.session = await launchBrowser({
      gpu: this.gpu,
      headless: true,
      verifyGpu: true,
      autoCloseOnSignal: true,
    });
    this.context = await this.session.browser.newContext({
      viewport: this.viewport,
      ignoreHTTPSErrors: true,
    });
    // Dedicated same-origin helper page anchored on a static JSON endpoint:
    // resolves *.localhost natively in Chromium, shares session cookies with
    // this.page, and avoids SPA client-side redirects destroying execution context.
    this.apiPage = await this.context.newPage();
    this.page = await this.context.newPage();
    // Auto-inject Probe A (LongTask), Probe C (WebAudio read-only telemetry), and Probe D (Visual audit helper)
    // across main page + all same-origin child frames starting at t=0.
    await this.page.addInitScript(buildInitProbeScript());
    this.telemetry = attachTelemetry(this.page);

    this.page.on('console', (msg) => {
      const type = msg.type();
      const text = msg.text();
      const now = Date.now();
      const rawLoc = typeof msg.location === 'function' ? msg.location() : null;
      const location = rawLoc && (rawLoc.url || rawLoc.lineNumber)
        ? { url: rawLoc.url || '', line: rawLoc.lineNumber ?? null, col: rawLoc.columnNumber ?? null }
        : null;

      if (type === 'error' || type === 'warning') {
        const clipped = text.slice(0, 2000);
        const bucketMap = type === 'error' ? this.consoleErrorMap : this.consoleWarnMap;
        const samples = type === 'error' ? this.consoleErrorSamples : this.consoleWarnSamples;
        const key = `${clipped}@@${location?.url || ''}`;
        const existing = bucketMap.get(key);
        if (existing) {
          existing.count += 1;
          existing.lastTs = now;
        } else if (bucketMap.size < 200) {
          bucketMap.set(key, { text: clipped, count: 1, firstTs: now, lastTs: now, location });
        }
        samples.push({ ts: now, text: clipped, location });
        if (samples.length > 200) {
          samples.splice(0, samples.length - 150);
        }

        const gpuWarn = classifyGpuValidationWarning(clipped);
        if (gpuWarn) {
          const gKey = `${gpuWarn.category}@@${clipped}`;
          const gExisting = this.gpuValidationWarnMap.get(gKey);
          if (gExisting) {
            gExisting.count += 1;
            gExisting.lastTs = now;
          } else if (this.gpuValidationWarnMap.size < 100) {
            this.gpuValidationWarnMap.set(gKey, {
              category: gpuWarn.category,
              level: type,
              text: clipped,
              count: 1,
              firstTs: now,
              lastTs: now,
              location,
            });
          }
        }
      }

      const matchesPrefix = this.logAll || this.logPrefixes.some((p) => text.includes(p));
      if (matchesPrefix || type === 'error' || type === 'warning') {
        const entry = { ts: now, type, category: classifyEngineLog(text), text: text.slice(0, 2000), ...(location ? { location } : {}) };
        this.engineLogs.push(entry);
        if (this.engineLogs.length > 2000) {
          this.engineLogs.splice(0, this.engineLogs.length - 1500);
        }
        if (entry.category !== 'general' || type === 'error' || type === 'warning') {
          this.engineHighlights.push(entry);
          if (this.engineHighlights.length > 400) {
            this.engineHighlights.splice(0, this.engineHighlights.length - 300);
          }
        }
      }
    });

    this.page.on('dialog', async (dialog) => {
      this.dialogs.push({
        ts: Date.now(),
        type: dialog.type(),
        message: dialog.message(),
        action: this.dialogMode,
      });
      try {
        if (this.dialogMode === 'dismiss') await dialog.dismiss();
        else await dialog.accept();
      } catch {
        // Ignore already-closed dialog.
      }
    });

    this.page.on('response', (res) => {
      const url = res.url();
      const method = res.request().method();
      if (url.includes('/api/v1/saves') && (method === 'POST' || method === 'PUT')) {
        this.saveApiEvents.push({ ts: Date.now(), method, url, status: res.status() });
      }
    });

    if (this.baseUrl) {
      await this.ensureApiOrigin();
      if (this.username && this.password) {
        await this.login(this.username, this.password);
      }
    }

    const gpu = this.getGpuTelemetry();
    return {
      gpu_mode: this.session.gpuMode,
      hardware_accelerated: this.session.hardwareAccelerated,
      webgl_renderer: this.session.webgl?.renderer || null,
      webgl_vendor: this.session.webgl?.vendor || null,
      webglVendor: gpu.webglVendor,
      webglRenderer: gpu.webglRenderer,
      isSwiftShader: gpu.isSwiftShader,
      hardwareAccelerated: gpu.hardwareAccelerated,
      gpu,
      fallback_reason: gpu.fallbackReason,
      logged_in: this.loggedIn,
    };
  }

  getGpuTelemetry() {
    return buildGpuTelemetry({
      gpuMode: this.session?.gpuMode || null,
      requestedGpu: this.session?.requestedGpu || this.gpu || null,
      hardwareAccelerated: this.session?.hardwareAccelerated,
      fallbackReason: this.session?.fallbackReason || null,
      dri: this.session?.dri || null,
      webgl: this.session?.webgl || {},
    });
  }

  async setProbePhase(phase) {
    if (!this.page) return;
    const frames = this.page.frames();
    await Promise.all(frames.map((f) => f.evaluate((p) => {
      window.__retromProbe?.setPhase?.(p);
    }, phase).catch(() => {})));
  }

  async collectLongTasks() {
    if (!this.page) return aggregateLongTaskSnapshots([]);
    const frames = this.page.frames();
    const snapshots = await Promise.all(frames.map((f) => f.evaluate(() => {
      return window.__retromProbe?.getLongTasks?.() || null;
    }).catch(() => null)));
    return aggregateLongTaskSnapshots(snapshots.filter(Boolean));
  }

  async collectAudioHealth() {
    if (!this.page) return aggregateAudioSnapshots([]);
    const frames = this.page.frames();
    const snapshots = await Promise.all(frames.map((f) => f.evaluate(() => {
      return window.__retromProbe?.getAudioHealth?.() || null;
    }).catch(() => null)));
    return aggregateAudioSnapshots(snapshots.filter(Boolean));
  }

  resetLogs() {
    this.telemetry?.reset();
    this.engineLogs = [];
    this.engineHighlights = [];
    this.consoleErrorMap.clear();
    this.consoleWarnMap.clear();
    this.consoleErrorSamples = [];
    this.consoleWarnSamples = [];
    this.gpuValidationWarnMap.clear();
    this.lastBootProbe = null;
    this.dialogs = [];
    this.saveApiEvents = [];
    this.shotCounter = 0;
  }

  async ensureApiOrigin() {
    if (!this.baseUrl || !this.apiPage) return;
    const targetOrigin = new URL(this.baseUrl).origin;
    let currentOrigin = '';
    try {
      currentOrigin = new URL(this.apiPage.url()).origin;
    } catch {
      currentOrigin = '';
    }
    if (currentOrigin !== targetOrigin) {
      await this.apiPage.goto(`${this.baseUrl}/api/v1/auth/context`, {
        waitUntil: 'domcontentloaded',
        timeout: 30_000,
      });
    }
  }

  async apiJson(method, apiPath, body) {
    await this.ensureApiOrigin();
    const upper = String(method || 'GET').toUpperCase();
    const headers = { Accept: 'application/json' };
    if (!['GET', 'HEAD', 'OPTIONS'].includes(upper)) {
      headers['X-Retrom-Csrf'] = this.csrfToken || '1';
    }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    return this.apiPage.evaluate(
      async ({ reqPath, reqMethod, reqHeaders, bodyText }) => {
        const res = await fetch(reqPath, {
          method: reqMethod,
          credentials: 'same-origin',
          headers: reqHeaders,
          ...(bodyText !== null ? { body: bodyText } : {}),
        });
        const text = await res.text();
        let data = null;
        try {
          data = text ? JSON.parse(text) : null;
        } catch {
          data = { raw: text.slice(0, 1000) };
        }
        return { ok: res.ok, status: res.status, data };
      },
      {
        reqPath: apiPath,
        reqMethod: upper,
        reqHeaders: headers,
        bodyText: body === undefined ? null : JSON.stringify(body),
      },
    );
  }

  async login(username, password) {
    const ctxRes = await this.apiJson('GET', '/api/v1/auth/context').catch(() => null);
    if (ctxRes?.ok && typeof ctxRes.data?.csrfToken === 'string' && ctxRes.data.csrfToken) {
      this.csrfToken = ctxRes.data.csrfToken;
    }
    const res = await this.apiJson('POST', '/api/v1/auth/login', { username, password });
    if (!res.ok) {
      throw new Error(`Login failed (${res.status}): ${JSON.stringify(res.data)}`);
    }
    if (typeof res.data?.csrfToken === 'string' && res.data.csrfToken) {
      this.csrfToken = res.data.csrfToken;
    } else {
      const afterCtx = await this.apiJson('GET', '/api/v1/auth/context').catch(() => null);
      if (afterCtx?.ok && typeof afterCtx.data?.csrfToken === 'string' && afterCtx.data.csrfToken) {
        this.csrfToken = afterCtx.data.csrfToken;
      }
    }
    this.loggedIn = true;
    return res.data;
  }

  async getGameInfo(gameId) {
    const detail = await this.apiJson('GET', `/api/v1/admin/games/${encodeURIComponent(gameId)}`);
    if (!detail.ok) {
      throw new Error(`GET admin game failed (${detail.status}): ${JSON.stringify(detail.data)}`);
    }
    const game = detail.data?.game || null;
    const runtimeConfig = detail.data?.runtimeConfig || game?.runtimeConfig || null;
    let launches = null;
    if (runtimeConfig) {
      const lres = await this.apiJson(
        'POST',
        `/api/v1/admin/games/${encodeURIComponent(gameId)}/runtime-options/launches`,
        runtimeConfig,
      );
      launches = lres.ok ? lres.data : { errorStatus: lres.status, error: lres.data };
    }
    let platformOptions = null;
    const platformId = game?.platformId;
    if (platformId === 'kirikiri' || platformId === 'rpgmaker' || platformId === 'dos') {
      const pres = await this.apiJson(
        'GET',
        `/api/v1/admin/games/${encodeURIComponent(gameId)}/runtime-options/${platformId}`,
      );
      platformOptions = pres.ok ? pres.data : { errorStatus: pres.status, error: pres.data };
    }
    const savesRes = await this.apiJson('GET', `/api/v1/saves?gameId=${encodeURIComponent(gameId)}&offset=0&limit=10`);

    return {
      game,
      runtimeConfig,
      launches,
      platformOptions,
      saves: savesRes.ok ? savesRes.data : null,
    };
  }

  async setLaunchScheme(gameId, schemeId) {
    const info = await this.getGameInfo(gameId);
    const items = info.launches?.items || [];
    const target = items.find((i) => i.id === schemeId);
    if (!target) {
      throw new Error(`Launch scheme "${schemeId}" not found. Available: ${items.map((i) => i.id).join(', ')}`);
    }
    const patchRes = await this.apiJson('PATCH', `/api/v1/admin/games/${encodeURIComponent(gameId)}`, {
      version: info.game?.version,
      runtimeConfig: target.configuration,
    });
    if (!patchRes.ok) {
      throw new Error(`PATCH launch scheme failed (${patchRes.status}): ${JSON.stringify(patchRes.data)}`);
    }
    return { selectedId: target.id, label: target.label, version: patchRes.data?.game?.version };
  }

  async closeRun() {
    const prevRun = this.currentRunId;
    this.currentRunId = null;
    try {
      await this.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 10_000 });
    } catch {
      // Ignore cleanup navigation errors.
    }
    if (prevRun) {
      try {
        await this.apiJson('DELETE', `/api/v1/runs/${encodeURIComponent(prevRun)}`);
      } catch {
        // Ignore if run already deleted/expired.
      }
    }
    return { closedRunId: prevRun };
  }

  async openGame({
    gameId,
    coreId = undefined,
    purpose = 'auto',
    saveId = undefined,
    outDir,
    bootTimeoutMs = 45_000,
    settleMs = 3_000,
    measureFpsMs = 2_000,
    dialogMode = 'accept',
    probeToolbar = false,
    probeIntervalMs = 800,
  }) {
    await this.closeRun();
    this.resetLogs();
    this.currentGameId = gameId;
    const resolvedCore = coreId !== undefined ? coreId : this.defaultCoreId;
    this.currentCoreId = resolvedCore || '';
    this.dialogMode = dialogMode;
    this.currentOutDir = path.resolve(outDir || `/tmp/retrom_playtest_shots_${gameId}`);
    fs.mkdirSync(this.currentOutDir, { recursive: true });

    let resolvedPurpose = purpose;
    if (resolvedPurpose === 'auto') {
      const detail = await this.apiJson('GET', `/api/v1/admin/games/${encodeURIComponent(gameId)}`);
      const status = detail.data?.game?.status;
      resolvedPurpose = status === 'published' ? 'play' : 'review';
    }
    this.currentPurpose = resolvedPurpose;

    const body = { gameId, purpose: resolvedPurpose };
    if (resolvedCore) body.coreId = resolvedCore;
    if (saveId) body.saveId = saveId;

    const runRes = await this.apiJson('POST', '/api/v1/runs', body);
    if (!runRes.ok) {
      return {
        ok: false,
        stage: 'create_run',
        status: runRes.status,
        error: runRes.data,
        gpu: this.getGpuTelemetry(),
        telemetry: this.getDiagnostics(),
      };
    }

    const run = runRes.data;
    this.currentRunId = run.id;
    const playUrl = `${this.baseUrl}/play/${encodeURIComponent(run.id)}`;

    const bootStart = Date.now();
    await this.page.goto(playUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });

    const bootResult = await this.waitForBoot(bootTimeoutMs, {
      probeToolbar: Boolean(probeToolbar),
      probeIntervalMs: Number(probeIntervalMs) || 800,
    });
    const bootMs = Date.now() - bootStart;

    if (bootResult.status === 'running') {
      await this.setProbePhase('playing');
      // Always close default-open debug panels (RETROM_MODE=test), hide toolbar, and resume if paused
      // BEFORE settleMs, 01_boot.webp capture, and initial FPS sampling.
      await this.ensureCleanGameplayViewport();
      if (settleMs > 0) {
        await this.page.waitForTimeout(settleMs);
      }
    }

    const shotName = saveId ? '01_restored_boot' : '01_boot';
    const shot = await this.captureShot(shotName, { fullPage: bootResult.status !== 'running' });

    let fps = null;
    if (bootResult.status === 'running' && measureFpsMs > 0) {
      fps = await this.measureGameFps(measureFpsMs);
    }

    const [runtime, longTasks, audioHealth] = await Promise.all([
      this.inspectRuntime(),
      this.collectLongTasks(),
      this.collectAudioHealth(),
    ]);

    const toolbarMetrics = bootResult.toolbarProbe || null;
    const bootProbe = toolbarMetrics
      ? {
        ...toolbarMetrics,
        maxLongTaskMs: longTasks.maxLongTaskMs,
        totalLongTaskMs: longTasks.totalLongTaskMs,
        countOver200ms: longTasks.countOver200ms,
        countOver500ms: longTasks.countOver500ms,
        byPhase: longTasks.byPhase,
        starvationWarning: Boolean(
          longTasks.maxLongTaskMs > 500 ||
          (toolbarMetrics.toolbarMaxMs !== null && toolbarMetrics.toolbarMaxMs > 1000) ||
          (toolbarMetrics.toolbarClicksTotal > 0 && toolbarMetrics.toolbarClicksOk < toolbarMetrics.toolbarClicksTotal),
        ),
      }
      : {
        maxLongTaskMs: longTasks.maxLongTaskMs,
        totalLongTaskMs: longTasks.totalLongTaskMs,
        countOver200ms: longTasks.countOver200ms,
        countOver500ms: longTasks.countOver500ms,
        byPhase: longTasks.byPhase,
        starvationWarning: longTasks.starvationWarning,
      };
    this.lastBootProbe = bootProbe;

    return {
      ok: bootResult.status === 'running',
      bootStatus: bootResult.status,
      bootError: bootResult.error || null,
      bootMs,
      runId: run.id,
      playUrl,
      purpose: resolvedPurpose,
      coreId: run.coreId || resolvedCore || null,
      saveId: saveId || null,
      extinfo: run.extinfo || null,
      gpu: this.getGpuTelemetry(),
      screenshot: shot,
      fps,
      longTasks,
      bootProbe,
      audioHealth,
      runtime,
      telemetry: this.getDiagnostics(),
    };
  }

  async probeEventLoopPing() {
    const t0 = Date.now();
    try {
      const inner = await this.page.evaluate(() => new Promise((resolve) => {
        const s = performance.now();
        setTimeout(() => {
          resolve({ timerDriftMs: Math.round((performance.now() - s) * 10) / 10 });
        }, 0);
      }));
      const roundtripMs = Date.now() - t0;
      return {
        ok: true,
        roundtripMs,
        timerDriftMs: inner?.timerDriftMs ?? null,
      };
    } catch (err) {
      return {
        ok: false,
        roundtripMs: Date.now() - t0,
        timerDriftMs: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async probeToolbarClickOnce({ duringLoading = false, loadingText = null } = {}) {
    const ts = Date.now();
    try {
      await this.page.mouse.move(Math.round(this.viewport.width / 2), 6);
      const handle = this.page.locator('.player-hud-handle').first();
      if (await handle.isVisible().catch(() => false)) {
        await handle.hover({ timeout: 800 }).catch(() => {});
      }
      // Allow the 160ms toolbar slide-in CSS transition to complete before hit-testing.
      await this.page.waitForTimeout(220);
      const btn = this.page.locator('.player-control.player-debug-control').first();
      const visible = await btn.isVisible().catch(() => false);
      if (!visible) {
        return {
          ts,
          duringLoading,
          loadingText,
          visible: false,
          hitTestOk: false,
          ok: false,
          skipped: true,
          latencyMs: null,
          reason: 'debug_button_not_visible',
        };
      }
      const info = await btn.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const topEl = document.elementFromPoint(cx, cy);
        const hitTestOk = Boolean(topEl && (topEl === el || el.contains(topEl)));
        return {
          cx,
          cy,
          hitTestOk,
          pressedBefore: el.getAttribute('aria-pressed'),
        };
      });

      const clickStart = Date.now();
      await this.page.mouse.click(info.cx, info.cy, { delay: 10 });
      const targetPressed = info.pressedBefore === 'true' ? 'false' : 'true';
      let flipped = false;
      const waitDeadline = Date.now() + 2500;
      while (Date.now() < waitDeadline) {
        const cur = await btn.getAttribute('aria-pressed').catch(() => null);
        if (cur === targetPressed) {
          flipped = true;
          break;
        }
        await this.page.waitForTimeout(25);
      }
      const latencyMs = Date.now() - clickStart;
      const pressedAfter = await btn.getAttribute('aria-pressed').catch(() => null);
      return {
        ts,
        duringLoading,
        loadingText,
        visible: true,
        hitTestOk: info.hitTestOk,
        ok: flipped && info.hitTestOk,
        skipped: false,
        latencyMs,
        pressedBefore: info.pressedBefore,
        pressedAfter,
      };
    } catch (err) {
      return {
        ts,
        duringLoading,
        loadingText,
        visible: false,
        hitTestOk: false,
        ok: false,
        skipped: false,
        latencyMs: Date.now() - ts,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async ensureCleanGameplayViewport() {
    try {
      const btn = this.page.locator('.player-control.player-debug-control').first();
      // 1. Close 调试信息 if open (default-open in RETROM_MODE=test or left open by even-count boot-probe clicks)
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const pressed = await btn.getAttribute('aria-pressed').catch(() => null);
        if (pressed !== 'true') break;
        await this.page.mouse.move(Math.round(this.viewport.width / 2), 6);
        const handle = this.page.locator('.player-hud-handle').first();
        if (await handle.isVisible().catch(() => false)) {
          await handle.hover({ timeout: 800 }).catch(() => {});
        }
        await this.page.waitForTimeout(220);
        await btn.click({ force: true, timeout: 1500 }).catch(() => {});
        const deadline = Date.now() + 1200;
        while (Date.now() < deadline) {
          const cur = await btn.getAttribute('aria-pressed').catch(() => null);
          if (cur === 'false') break;
          await this.page.waitForTimeout(40);
        }
      }

      // 2. Move pointer cleanly off the top hover zone so toolbar retracts
      await this.page.mouse.move(Math.round(this.viewport.width / 2), Math.round(this.viewport.height / 2));
      await this.page.waitForTimeout(200);

      // 3. Dismiss toolbar backdrop if still present
      const dismiss = this.page.locator('.player-hud-dismiss').first();
      if (await dismiss.isVisible().catch(() => false)) {
        await dismiss.click({ force: true, timeout: 1000 }).catch(() => {});
        await this.page.waitForTimeout(200);
      }

      // 4. Resume game if toolbar interaction left the player paused (已暂停)
      const pauseOverlay = this.page.locator('.player-pause-overlay.is-visible').first();
      if (await pauseOverlay.isVisible().catch(() => false)) {
        await pauseOverlay.click({ force: true, timeout: 1500 }).catch(() => {});
        const resumeDeadline = Date.now() + 1500;
        while (Date.now() < resumeDeadline) {
          if (!(await pauseOverlay.isVisible().catch(() => false))) break;
          await this.page.waitForTimeout(50);
        }
      }

      // Wait briefly for 150-180ms panel/toolbar fade-out transitions to settle
      await this.page.waitForTimeout(200);
    } catch {
      // Ignore cleanup failures.
    }
  }

  async ensureDebugPanelClosed() {
    await this.ensureCleanGameplayViewport();
  }

  async waitForBoot(timeoutMs = 45_000, { probeToolbar = false, probeIntervalMs = 800 } = {}) {
    const deadline = Date.now() + timeoutMs;
    const pingSamples = [];
    const toolbarSamples = [];
    let lastProbeAt = 0;

    while (Date.now() < deadline) {
      const state = await this.inspectRuntime();
      if (state.failureText) {
        if (probeToolbar) await this.ensureDebugPanelClosed();
        return {
          status: 'failed',
          error: state.failureText,
          toolbarProbe: probeToolbar ? this._summarizeToolbarProbe(toolbarSamples, pingSamples) : null,
        };
      }
      if (state.hasCanvas && state.canvasBox && state.canvasBox.width > 10 && state.canvasBox.height > 10 && !state.loadingVisible) {
        if (probeToolbar) {
          // If boot completed before a toolbar click could be sampled during loading, do one quick verification sample.
          const attempted = toolbarSamples.filter((s) => !s.skipped);
          if (attempted.length === 0) {
            const ping = await this.probeEventLoopPing();
            pingSamples.push(ping);
            const clickRes = await this.probeToolbarClickOnce({ duringLoading: false, loadingText: null });
            toolbarSamples.push(clickRes);
          }
          await this.ensureDebugPanelClosed();
        }
        return {
          status: 'running',
          error: null,
          toolbarProbe: probeToolbar ? this._summarizeToolbarProbe(toolbarSamples, pingSamples) : null,
        };
      }

      if (probeToolbar && Date.now() - lastProbeAt >= Math.max(250, probeIntervalMs)) {
        lastProbeAt = Date.now();
        const ping = await this.probeEventLoopPing();
        pingSamples.push(ping);
        const clickRes = await this.probeToolbarClickOnce({
          duringLoading: Boolean(state.loadingVisible),
          loadingText: state.loadingText || null,
        });
        toolbarSamples.push(clickRes);
      }
      await this.page.waitForTimeout(probeToolbar ? 200 : 350);
    }

    if (probeToolbar) await this.ensureDebugPanelClosed();
    const finalState = await this.inspectRuntime();
    return {
      status: finalState.failureText ? 'failed' : 'timeout',
      error: finalState.failureText || `Timed out waiting for game canvas (loading=${finalState.loadingText || 'unknown'})`,
      toolbarProbe: probeToolbar ? this._summarizeToolbarProbe(toolbarSamples, pingSamples) : null,
    };
  }

  _summarizeToolbarProbe(toolbarSamples = [], pingSamples = []) {
    const attempted = toolbarSamples.filter((s) => !s.skipped);
    const okClicks = attempted.filter((s) => s.ok);
    const latencies = attempted.map((s) => s.latencyMs).filter((v) => typeof v === 'number');
    const latSummary = summarizeLatencies(latencies);
    const pingRoundtrips = pingSamples.filter((p) => p.ok).map((p) => p.roundtripMs);
    const pingDrifts = pingSamples.filter((p) => p.ok && typeof p.timerDriftMs === 'number').map((p) => p.timerDriftMs);
    return {
      toolbarClicksOk: okClicks.length,
      toolbarClicksTotal: attempted.length,
      toolbarClicksOkTotal: `${okClicks.length}/${attempted.length}`,
      toolbarMedianMs: latSummary.medianMs,
      toolbarMaxMs: latSummary.maxMs,
      toolbarSamples: toolbarSamples.slice(-20),
      eventLoopPing: {
        roundtrip: summarizeLatencies(pingRoundtrips),
        timerDrift: summarizeLatencies(pingDrifts),
        failures: pingSamples.filter((p) => !p.ok).length,
      },
    };
  }

  async bootProbe(options = {}) {
    if (options.gameId) {
      const openResult = await this.openGame({
        ...options,
        probeToolbar: true,
        probeIntervalMs: options.probeIntervalMs ? Number(options.probeIntervalMs) : 800,
      });
      return {
        ok: openResult.ok,
        mode: 'open_with_probe',
        bootStatus: openResult.bootStatus,
        bootMs: openResult.bootMs,
        ...(openResult.bootProbe || {}),
        gpu: openResult.gpu,
        audioHealth: openResult.audioHealth,
        open: openResult,
      };
    }

    // Live probe on an already-open page
    const pingSamples = [];
    const toolbarSamples = [];
    const state = await this.inspectRuntime();
    for (let i = 0; i < 2; i += 1) {
      pingSamples.push(await this.probeEventLoopPing());
      toolbarSamples.push(await this.probeToolbarClickOnce({
        duringLoading: Boolean(state.loadingVisible),
        loadingText: state.loadingText || null,
      }));
      await this.page.waitForTimeout(120);
    }
    await this.ensureDebugPanelClosed();
    const [longTasks, audioHealth] = await Promise.all([
      this.collectLongTasks(),
      this.collectAudioHealth(),
    ]);
    const tb = this._summarizeToolbarProbe(toolbarSamples, pingSamples);
    const starvationWarning = Boolean(
      longTasks.maxLongTaskMs > 500 ||
      (tb.toolbarMaxMs !== null && tb.toolbarMaxMs > 1000) ||
      (tb.toolbarClicksTotal > 0 && tb.toolbarClicksOk < tb.toolbarClicksTotal),
    );
    return {
      ok: true,
      mode: 'live_probe',
      maxLongTaskMs: longTasks.maxLongTaskMs,
      totalLongTaskMs: longTasks.totalLongTaskMs,
      countOver200ms: longTasks.countOver200ms,
      countOver500ms: longTasks.countOver500ms,
      byPhase: longTasks.byPhase,
      ...tb,
      starvationWarning,
      gpu: this.getGpuTelemetry(),
      audioHealth,
      telemetry: this.getDiagnostics(),
    };
  }

  async getGameFrame() {
    const frames = this.page.frames();
    for (const f of frames) {
      if (f === this.page.mainFrame()) continue;
      const el = await f.frameElement().catch(() => null);
      if (!el) continue;
      const cls = await el.getAttribute('class').catch(() => '');
      if (cls && cls.includes('player-frame')) return f;
    }
    return frames.length > 1 ? frames[1] : this.page.mainFrame();
  }

  async inspectRuntime() {
    const top = await this.page.evaluate(() => {
      const failureEl = document.querySelector('.player-failure .player-loading-error') || document.querySelector('.player-failure');
      const loadingLayer = document.querySelector('.player-loading:not(.player-failure)');
      const loadingStatus = document.querySelector('.player-loading-status');
      const syncStatus = document.querySelector('.player-sync-status');
      const saveBtn = document.querySelector('.player-save-button');
      const restoreBtn = [...document.querySelectorAll('.player-save-upload-progress button')]
        .find((b) => b.textContent?.includes('恢复预览存档'));
      const uploadNotice = document.querySelector('.player-save-upload-progress');
      const toasts = [...document.querySelectorAll('[role="status"], [role="alert"]')]
        .map((el) => el.textContent?.trim())
        .filter(Boolean)
        .slice(-5);

      const iframe = document.querySelector('iframe.player-frame');
      let hasIframe = Boolean(iframe);
      let hasCanvas = false;
      let canvasBox = null;
      let canvasPixels = null;
      let moduleInfo = null;
      let sameOriginFrame = false;

      if (iframe) {
        try {
          const doc = iframe.contentDocument;
          const win = iframe.contentWindow;
          if (doc && win) {
            sameOriginFrame = true;
            const canvas = doc.querySelector('canvas#canvas') || doc.querySelector('canvas');
            if (canvas) {
              hasCanvas = true;
              const iframeRect = iframe.getBoundingClientRect();
              const cRect = canvas.getBoundingClientRect();
              canvasBox = {
                x: Math.round(iframeRect.left + cRect.left),
                y: Math.round(iframeRect.top + cRect.top),
                width: Math.round(cRect.width),
                height: Math.round(cRect.height),
              };
              canvasPixels = { width: canvas.width, height: canvas.height };
            }
            const mod = win.Module;
            if (mod) {
              let bookmarkReady = null;
              try {
                bookmarkReady = typeof mod._krkr2_host_bookmark_is_ready === 'function'
                  ? mod._krkr2_host_bookmark_is_ready()
                  : null;
              } catch {
                bookmarkReady = null;
              }
              moduleInfo = {
                startupXp3Path: mod._startupXp3Path || null,
                arguments: Array.isArray(mod.arguments) ? mod.arguments : [],
                resourceOverlayCount: Array.isArray(mod._resourceOverlayFiles) ? mod._resourceOverlayFiles.length : 0,
                resourceOverlaySample: Array.isArray(mod._resourceOverlayFiles) ? mod._resourceOverlayFiles.slice(0, 12) : [],
                bookmarkReady,
                hasVlfs: Boolean(win.VLFS),
              };
            }
          }
        } catch {
          sameOriginFrame = false;
        }
      } else {
        const directCanvas = document.querySelector('.player-runtime-mount canvas') || document.querySelector('canvas');
        if (directCanvas) {
          hasCanvas = true;
          const cRect = directCanvas.getBoundingClientRect();
          canvasBox = {
            x: Math.round(cRect.left),
            y: Math.round(cRect.top),
            width: Math.round(cRect.width),
            height: Math.round(cRect.height),
          };
          canvasPixels = { width: directCanvas.width, height: directCanvas.height };
        }
      }

      return {
        url: location.href,
        failureText: failureEl ? failureEl.textContent?.trim() || 'Player failure' : null,
        loadingVisible: Boolean(loadingLayer),
        loadingText: loadingStatus ? loadingStatus.textContent?.trim() : null,
        syncStatus: syncStatus ? syncStatus.textContent?.trim() : null,
        saveButtonText: saveBtn ? saveBtn.textContent?.trim() : null,
        saveButtonEnabled: saveBtn ? !saveBtn.disabled : false,
        restorePreviewAvailable: Boolean(restoreBtn && !restoreBtn.disabled),
        uploadNoticeText: uploadNotice ? uploadNotice.textContent?.trim() : null,
        toasts,
        hasIframe,
        sameOriginFrame,
        hasCanvas,
        canvasBox,
        canvasPixels,
        moduleInfo,
      };
    });

    // Cross-origin isolated iframe fallback (e.g. RPG Maker MV/MZ, TyranoScript)
    if (top.hasIframe && !top.sameOriginFrame) {
      try {
        const canvasLoc = this.page.frameLocator('iframe.player-frame').locator('canvas').first();
        const box = await canvasLoc.boundingBox({ timeout: 500 }).catch(() => null);
        if (box && box.width > 10 && box.height > 10) {
          top.hasCanvas = true;
          top.canvasBox = {
            x: Math.round(box.x),
            y: Math.round(box.y),
            width: Math.round(box.width),
            height: Math.round(box.height),
          };
        }
      } catch {
        // Canvas may still be mounting.
      }
    }
    return top;
  }

  async getCanvasBox() {
    const state = await this.inspectRuntime();
    if (state.canvasBox && state.canvasBox.width > 10 && state.canvasBox.height > 10) {
      return state.canvasBox;
    }
    return null;
  }

  async focusCanvas() {
    const frame = await this.getGameFrame();
    await frame.evaluate(() => {
      const canvas = document.querySelector('canvas#canvas') || document.querySelector('canvas');
      window.focus?.();
      canvas?.focus?.({ preventScroll: true });
    }).catch(() => {});
  }

  async captureShot(name, { fullPage = false } = {}) {
    if (!this.currentOutDir) {
      this.currentOutDir = '/tmp/retrom_playtest_shots';
      fs.mkdirSync(this.currentOutDir, { recursive: true });
    }
    this.shotCounter += 1;
    const safeName = String(name || `shot_${String(this.shotCounter).padStart(2, '0')}`)
      .replace(/[^a-zA-Z0-9._-]+/g, '_');
    let basePath = path.join(this.currentOutDir, safeName);
    if (fs.existsSync(`${basePath}.png`) || fs.existsSync(`${basePath}.webp`)) {
      basePath = path.join(this.currentOutDir, `${safeName}_${Date.now()}`);
    }
    const pngPath = `${basePath}.png`;

    const box = fullPage ? null : await this.getCanvasBox();
    if (box) {
      const clip = {
        x: Math.max(0, box.x),
        y: Math.max(0, box.y),
        width: Math.max(1, Math.min(box.width, this.viewport.width - Math.max(0, box.x))),
        height: Math.max(1, Math.min(box.height, this.viewport.height - Math.max(0, box.y))),
      };
      await this.page.screenshot({ path: pngPath, clip });
    } else {
      await this.page.screenshot({ path: pngPath, fullPage: Boolean(fullPage) });
    }

    const [webpInfo, luma] = await Promise.all([
      convertPngToWebp(pngPath),
      analyzeImageLuma(pngPath),
    ]);

    return {
      name: safeName,
      preferred_path: webpInfo.preferred_path,
      webp_path: webpInfo.webp_path,
      source_png: webpInfo.source_path,
      width: webpInfo.width ?? luma.width,
      height: webpInfo.height ?? luma.height,
      webp_bytes: webpInfo.webp_bytes,
      original_bytes: webpInfo.original_bytes,
      captured_canvas: Boolean(box),
      luma_mean: luma.luma_mean,
      luma_std: luma.luma_std,
      is_black_screen: luma.is_black_screen,
      is_uniform_screen: luma.is_uniform_screen,
    };
  }

  async measureGameFps(durationMs = 2500) {
    const clamped = Math.max(500, Math.min(15_000, Number(durationMs) || 2500));
    const frame = await this.getGameFrame();
    const inIframe = frame !== this.page.mainFrame();

    const stats = await frame.evaluate((ms) => new Promise((resolve) => {
      const deltas = [];
      const timestamps = [];
      let start = 0;
      let last = 0;

      function step(now) {
        if (!start) {
          start = now;
          last = now;
          timestamps.push(now);
        } else {
          deltas.push(now - last);
          timestamps.push(now);
          last = now;
        }
        if (now - start >= ms) {
          const totalMs = Math.max(1, now - start);
          const sorted = [...deltas].sort((a, b) => a - b);
          const pick = (q) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] : 0;
          const avgDelta = deltas.length ? deltas.reduce((a, b) => a + b, 0) / deltas.length : 0;
          const avgFps = deltas.length / (totalMs / 1000);

          const bucketMs = 500;
          const bucketFps = [];
          let bStart = timestamps[0];
          let bFrames = 0;
          for (let i = 1; i < timestamps.length; i += 1) {
            bFrames += 1;
            const elapsed = timestamps[i] - bStart;
            if (elapsed >= bucketMs) {
              bucketFps.push(bFrames / (elapsed / 1000));
              bStart = timestamps[i];
              bFrames = 0;
            }
          }
          const minFps = bucketFps.length ? Math.min(...bucketFps) : avgFps;
          const maxFps = bucketFps.length ? Math.max(...bucketFps) : avgFps;
          let gt33ms = 0;
          let gt50ms = 0;
          let gt100ms = 0;
          let gt250ms = 0;
          for (const d of deltas) {
            if (d > 33.3) gt33ms += 1;
            if (d > 50) gt50ms += 1;
            if (d > 100) gt100ms += 1;
            if (d > 250) gt250ms += 1;
          }

          resolve({
            window_ms: Math.round(totalMs),
            frames: deltas.length,
            avg_fps: Math.round(avgFps * 10) / 10,
            min_fps: Math.round(minFps * 10) / 10,
            max_fps: Math.round(maxFps * 10) / 10,
            frame_time_ms: {
              avg: Math.round(avgDelta * 100) / 100,
              p50: Math.round(pick(0.5) * 100) / 100,
              p95: Math.round(pick(0.95) * 100) / 100,
              max: Math.round((sorted.length ? sorted[sorted.length - 1] : 0) * 100) / 100,
            },
            hitches: { gt33ms, gt50ms, gt100ms, gt250ms },
          });
          return;
        }
        requestAnimationFrame(step);
      }
      requestAnimationFrame(step);
    }), clamped);

    const gpu = this.getGpuTelemetry();
    return {
      ...stats,
      in_iframe: inIframe,
      gpu_mode: this.session?.gpuMode || null,
      hardware_accelerated: this.session?.hardwareAccelerated ?? null,
      webgl_renderer: this.session?.webgl?.renderer || null,
      webglVendor: gpu.webglVendor,
      webglRenderer: gpu.webglRenderer,
      isSwiftShader: gpu.isSwiftShader,
      hardwareAccelerated: gpu.hardwareAccelerated,
    };
  }

  async auditCanvasVisual({ maxWidth = 320, saveShotName = null } = {}) {
    const clampedW = Math.max(64, Math.min(640, Number(maxWidth) || 320));
    let audit = null;

    // 1. Try fast in-page direct Canvas 2D readback on game frame
    try {
      const frame = await this.getGameFrame();
      const direct = await frame.evaluate((mw) => {
        if (window.__retromProbe?.auditCanvas) {
          return window.__retromProbe.auditCanvas(mw);
        }
        return { ok: false, reason: 'probe_not_installed' };
      }, clampedW);
      // Protect against WebGL preserveDrawingBuffer:false returning cleared/empty backbuffers:
      // only trust direct readback if it succeeded with non-empty alpha and non-black content.
      if (direct && direct.ok && direct.alphaMean >= 0.05 && !direct.isAllBlack) {
        audit = direct;
      }
    } catch {
      // Fall through to compositor screenshot readback.
    }

    // 2. Fallback: in-memory compositor screenshot decoded via apiPage Canvas 2D
    //    (100% reliable for WebGL preserveDrawingBuffer:false, WebGPU, and cross-origin iframes).
    if (!audit) {
      const box = await this.getCanvasBox();
      if (!box) {
        return { ok: false, reason: 'canvas_unavailable', warnings: [] };
      }
      const clip = {
        x: Math.max(0, box.x),
        y: Math.max(0, box.y),
        width: Math.max(1, Math.min(box.width, this.viewport.width - Math.max(0, box.x))),
        height: Math.max(1, Math.min(box.height, this.viewport.height - Math.max(0, box.y))),
      };
      const pngBuf = await this.page.screenshot({ clip, type: 'png' });
      const b64 = pngBuf.toString('base64');
      // CSP-safe PNG decode in apiPage (no eval / new Function): returns downsampled RGBA
      // PLUS native-resolution 2px top/bottom edge strips so 4x downscale never triggers false edge-clip hints.
      const decoded = await this.apiPage.evaluate(async ({ base64Png, mw }) => {
        const toB64 = (u8) => {
          const chunks = [];
          for (let i = 0; i < u8.length; i += 32768) {
            chunks.push(String.fromCharCode(...u8.subarray(i, i + 32768)));
          }
          return btoa(chunks.join(''));
        };
        const bin = atob(base64Png);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
        const blob = new Blob([bytes], { type: 'image/png' });
        const bitmap = await createImageBitmap(blob);
        const origW = bitmap.width;
        const origH = bitmap.height;
        const scale = Math.min(1, mw / origW);
        const tw = Math.max(16, Math.round(origW * scale));
        const th = Math.max(16, Math.round(origH * scale));
        const canvas = document.createElement('canvas');
        canvas.width = tw;
        canvas.height = th;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(bitmap, 0, 0, tw, th);
        const img = ctx.getImageData(0, 0, tw, th);

        let topStripBase64 = null;
        let bottomStripBase64 = null;
        if (origW >= 64 && origH >= 48) {
          const stripCanvas = document.createElement('canvas');
          stripCanvas.width = origW;
          stripCanvas.height = 2;
          const sctx = stripCanvas.getContext('2d', { willReadFrequently: true });
          if (sctx) {
            sctx.drawImage(bitmap, 0, 0, origW, 2, 0, 0, origW, 2);
            topStripBase64 = toB64(sctx.getImageData(0, 0, origW, 2).data);
            sctx.clearRect(0, 0, origW, 2);
            sctx.drawImage(bitmap, 0, origH - 2, origW, 2, 0, 0, origW, 2);
            bottomStripBase64 = toB64(sctx.getImageData(0, 0, origW, 2).data);
          }
        }
        bitmap.close?.();
        return {
          origW,
          origH,
          tw,
          th,
          rgbaBase64: toB64(img.data),
          topStripBase64,
          bottomStripBase64,
        };
      }, { base64Png: b64, mw: clampedW });
      const rgbaBuf = Buffer.from(decoded.rgbaBase64, 'base64');
      const nativeEdgeStrips = (decoded.topStripBase64 && decoded.bottomStripBase64)
        ? {
          width: decoded.origW,
          stripHeight: 2,
          topRgba: Buffer.from(decoded.topStripBase64, 'base64'),
          bottomRgba: Buffer.from(decoded.bottomStripBase64, 'base64'),
        }
        : null;
      audit = {
        ok: true,
        source: 'compositor_screenshot',
        canvasPixels: { width: decoded.origW, height: decoded.origH },
        ...computeVisualAuditFromRgba(rgbaBuf, decoded.tw, decoded.th, {
          nativeHeight: decoded.origH,
          nativeEdgeStrips,
          skipDownscaledEdgeClip: true,
        }),
      };
    }

    if (saveShotName) {
      audit.screenshot = await this.captureShot(saveShotName, { fullPage: false });
    }
    return audit;
  }

  async stressClick({
    count = 25,
    intervalMs = 180,
    x = 0.5,
    y = 0.5,
    px = false,
    menuToggle = false,
    settleMs = 500,
    shotPrefix = null,
  } = {}) {
    const totalClicks = Math.max(1, Math.min(200, Number(count) || 25));
    const stepInterval = Math.max(20, Math.min(5000, Number(intervalMs) || 180));
    const settleWait = Math.max(0, Math.min(10_000, Number(settleMs) ?? 500));
    const pt = await this.resolvePoint(x ?? 0.5, y ?? 0.5, Boolean(px));

    const diagBefore = this.getDiagnostics();
    const longBefore = await this.collectLongTasks();
    const frame = await this.getGameFrame();

    const takeCompactSample = async (tag, clickIndex) => {
      const res = await this.auditCanvasVisual({ maxWidth: 160 });
      if (!res.ok) return { tag, clickIndex, ok: false };
      return {
        tag,
        clickIndex,
        ok: true,
        source: res.source,
        overallLumaMean: res.lumaMean,
        upperLumaMean: res.upperLumaMean,
        lowerLumaMean: res.lowerLumaMean,
        pixelHash: res.pixelHash,
        blackSceneLitBottom: res.blackSceneLitBottom,
        isAllBlack: res.isAllBlack,
      };
    };

    const samples = [];
    samples.push(await takeCompactSample('before', 0));

    // Start continuous in-frame rAF sampler for the entire burst
    await frame.evaluate(() => {
      if (window.__retromStressRaf?.id) cancelAnimationFrame(window.__retromStressRaf.id);
      const state = {
        running: true,
        start: 0,
        last: 0,
        deltas: [],
        timestamps: [],
        id: 0,
      };
      const tick = (now) => {
        if (!state.running) return;
        if (!state.start) {
          state.start = now;
          state.last = now;
          state.timestamps.push(now);
        } else {
          state.deltas.push(now - state.last);
          state.timestamps.push(now);
          state.last = now;
        }
        state.id = requestAnimationFrame(tick);
      };
      window.__retromStressRaf = state;
      state.id = requestAnimationFrame(tick);
    }).catch(() => {});

    const sampleCheckpoints = new Set([
      Math.max(1, Math.round(totalClicks * 0.25)),
      Math.max(1, Math.round(totalClicks * 0.5)),
      Math.max(1, Math.round(totalClicks * 0.75)),
    ]);
    const menuMid = Math.max(2, Math.floor(totalClicks / 2));
    let menuTogglesExecuted = 0;

    for (let i = 1; i <= totalClicks; i += 1) {
      await this.page.mouse.click(pt.x, pt.y, { delay: 25 });
      if (menuToggle && i === menuMid) {
        await this.page.waitForTimeout(Math.min(150, stepInterval));
        await this.page.mouse.click(pt.x, pt.y, { button: 'right', delay: 25 });
        await this.page.waitForTimeout(Math.max(200, stepInterval));
        await this.page.keyboard.press('Escape').catch(() => {});
        await this.page.waitForTimeout(Math.min(150, stepInterval));
        menuTogglesExecuted += 1;
      }
      if (sampleCheckpoints.has(i)) {
        samples.push(await takeCompactSample(`mid_${i}`, i));
      }
      if (i < totalClicks) {
        await this.page.waitForTimeout(stepInterval);
      }
    }

    // Stop continuous rAF sampler and compute FPS statistics
    const rafFps = await frame.evaluate(() => {
      const state = window.__retromStressRaf;
      if (!state) return null;
      state.running = false;
      if (state.id) cancelAnimationFrame(state.id);
      const deltas = state.deltas || [];
      const timestamps = state.timestamps || [];
      const totalMs = timestamps.length >= 2 ? Math.max(1, timestamps[timestamps.length - 1] - timestamps[0]) : 1;
      const sorted = [...deltas].sort((a, b) => a - b);
      const pick = (q) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] : 0;
      const avgFps = deltas.length / (totalMs / 1000);
      const bucketFps = [];
      if (timestamps.length >= 2) {
        let bStart = timestamps[0];
        let bFrames = 0;
        for (let i = 1; i < timestamps.length; i += 1) {
          bFrames += 1;
          const elapsed = timestamps[i] - bStart;
          if (elapsed >= 500) {
            bucketFps.push(bFrames / (elapsed / 1000));
            bStart = timestamps[i];
            bFrames = 0;
          }
        }
      }
      const minFps = bucketFps.length ? Math.min(...bucketFps) : avgFps;
      let hitchesOver33ms = 0;
      let hitchesOver50ms = 0;
      let hitchesOver100ms = 0;
      for (const d of deltas) {
        if (d > 33.3) hitchesOver33ms += 1;
        if (d > 50) hitchesOver50ms += 1;
        if (d > 100) hitchesOver100ms += 1;
      }
      return {
        windowMs: Math.round(totalMs),
        frames: deltas.length,
        avg: Math.round(avgFps * 10) / 10,
        min: Math.round(minFps * 10) / 10,
        p50: Math.round(pick(0.5) * 100) / 100,
        p95: Math.round(pick(0.95) * 100) / 100,
        maxFrameMs: Math.round((sorted.length ? sorted[sorted.length - 1] : 0) * 100) / 100,
        hitchesOver33ms,
        hitchesOver50ms,
        hitchesOver100ms,
      };
    }).catch(() => null);

    if (settleWait > 0) {
      await this.page.waitForTimeout(settleWait);
    }

    const afterAudit = await this.auditCanvasVisual({ maxWidth: 320 });
    samples.push(afterAudit.ok ? {
      tag: 'after',
      clickIndex: totalClicks,
      ok: true,
      source: afterAudit.source,
      overallLumaMean: afterAudit.lumaMean,
      upperLumaMean: afterAudit.upperLumaMean,
      lowerLumaMean: afterAudit.lowerLumaMean,
      pixelHash: afterAudit.pixelHash,
      blackSceneLitBottom: afterAudit.blackSceneLitBottom,
      isAllBlack: afterAudit.isAllBlack,
    } : { tag: 'after', clickIndex: totalClicks, ok: false });

    const evalSummary = evaluateStressClickSamples(samples);
    const [longAfter, audioHealth, runtime] = await Promise.all([
      this.collectLongTasks(),
      this.collectAudioHealth(),
      this.inspectRuntime(),
    ]);
    const diagAfter = this.getDiagnostics();

    let anomalyShot = null;
    if (shotPrefix || evalSummary.blackSceneStuckTextbox || evalSummary.frozenUnresponsive) {
      const name = shotPrefix ? `${shotPrefix}_after` : 'stress_anomaly';
      anomalyShot = await this.captureShot(name, { fullPage: false });
    }

    return {
      ok: !runtime.failureText,
      clicksSent: totalClicks,
      intervalMs: stepInterval,
      point: pt,
      menuToggle: Boolean(menuToggle),
      menuTogglesExecuted,
      fps: rafFps,
      canvasFrameDelta: {
        sampleCount: evalSummary.sampleCount,
        uniqueHashes: evalSummary.uniqueHashes,
        changedTransitions: evalSummary.changedTransitions,
      },
      blackSceneStuckTextbox: evalSummary.blackSceneStuckTextbox,
      frozenUnresponsive: evalSummary.frozenUnresponsive,
      samples,
      afterVisualAudit: afterAudit,
      longTasksDelta: computeLongTaskDelta(longBefore, longAfter),
      newConsoleErrors: Math.max(0, diagAfter.consoleErrorCount - diagBefore.consoleErrorCount),
      newPageErrors: Math.max(0, diagAfter.pageErrorCount - diagBefore.pageErrorCount),
      newGpuValidationWarnings: Math.max(0, diagAfter.gpuValidationWarningCount - diagBefore.gpuValidationWarningCount),
      audioHealth,
      screenshot: anomalyShot,
      runtime,
    };
  }

  async resolvePoint(x, y, px = false) {
    if (px) return { x: Number(x), y: Number(y) };
    const box = await this.getCanvasBox();
    if (!box) {
      throw new Error('Cannot resolve normalized canvas coordinate: canvas bounding box unavailable');
    }
    return {
      x: Math.round(box.x + box.width * Number(x)),
      y: Math.round(box.y + box.height * Number(y)),
    };
  }

  async revealToolbar() {
    await this.page.mouse.move(Math.round(this.viewport.width / 2), 6);
    await this.page.waitForTimeout(250);
    const handle = this.page.locator('.player-hud-handle').first();
    if (await handle.isVisible().catch(() => false)) {
      await handle.hover({ force: true, timeout: 800 }).catch(() => {});
      await this.page.waitForTimeout(200);
    }
  }

  async syncSave(waitTimeoutMs = 15_000) {
    // Fast-path BEFORE touching toolbar: GAME_SAVE cores that already auto-synced via 2xx /api/v1/saves
    // (or review preview already recorded) have a disabled save button and can return in <50ms.
    const statePre = await this.inspectRuntime();
    if (!statePre.saveButtonEnabled) {
      const lastSuccessSave = [...this.saveApiEvents].reverse().find((ev) => ev.status >= 200 && ev.status < 300);
      if (lastSuccessSave) {
        return {
          ok: true,
          alreadyAutoSynced: true,
          mode: 'server_save',
          saveApiEvent: lastSuccessSave,
          runtime: statePre,
        };
      }
      if (this.currentPurpose === 'review' && statePre.restorePreviewAvailable) {
        return {
          ok: true,
          alreadyAutoSynced: true,
          mode: 'review_preview',
          runtime: statePre,
        };
      }
    }

    await this.revealToolbar();
    const stateBefore = await this.inspectRuntime();
    if (!stateBefore.saveButtonEnabled) {
      const lastSuccessSave = [...this.saveApiEvents].reverse().find((ev) => ev.status >= 200 && ev.status < 300);
      if (lastSuccessSave) {
        await this.ensureCleanGameplayViewport();
        return {
          ok: true,
          alreadyAutoSynced: true,
          mode: 'server_save',
          saveApiEvent: lastSuccessSave,
          runtime: stateBefore,
        };
      }
      if (this.currentPurpose === 'review' && stateBefore.restorePreviewAvailable) {
        await this.ensureCleanGameplayViewport();
        return {
          ok: true,
          alreadyAutoSynced: true,
          mode: 'review_preview',
          runtime: stateBefore,
        };
      }
      await this.ensureCleanGameplayViewport();
      return {
        ok: false,
        reason: 'save_button_disabled',
        hint: 'Platform save button is disabled (for GAME_SAVE cores, trigger an in-game save first).',
        runtime: stateBefore,
      };
    }

    const prevApiCount = this.saveApiEvents.length;
    await this.page.locator('.player-save-button').first().click({ force: true });

    // For STATE cores overwriting an existing save, confirm new/overwrite modal if shown
    await this.page.waitForTimeout(300);
    const createNewBtn = this.page.locator('[role="dialog"] button', { hasText: /覆盖|新建|创建/ }).first();
    if (await createNewBtn.isVisible().catch(() => false)) {
      await createNewBtn.click({ force: true }).catch(() => {});
    }

    const deadline = Date.now() + waitTimeoutMs;
    while (Date.now() < deadline) {
      const st = await this.inspectRuntime();
      if (this.currentPurpose === 'review' && st.restorePreviewAvailable) {
        return { ok: true, mode: 'review_preview', runtime: st };
      }
      if (this.currentPurpose === 'play' && this.saveApiEvents.length > prevApiCount) {
        const lastEv = this.saveApiEvents[this.saveApiEvents.length - 1];
        if (lastEv.status >= 200 && lastEv.status < 300) {
          return { ok: true, mode: 'server_save', saveApiEvent: lastEv, runtime: st };
        }
      }
      if (st.toasts.some((t) => t.includes('存档已同步') || t.includes('预览存档已保留'))) {
        return { ok: true, mode: this.currentPurpose, runtime: st };
      }
      await this.page.waitForTimeout(300);
    }
    return {
      ok: false,
      reason: 'sync_timeout',
      runtime: await this.inspectRuntime(),
      saveApiEvents: this.saveApiEvents.slice(-5),
    };
  }

  async restorePreview({ bootTimeoutMs = 45_000, settleMs = 3_000 } = {}) {
    const restoreBtn = this.page.locator('.player-save-upload-progress button', { hasText: '恢复预览存档' }).first();
    if (!(await restoreBtn.isVisible().catch(() => false))) {
      return { ok: false, reason: 'restore_preview_button_not_visible', runtime: await this.inspectRuntime() };
    }
    await restoreBtn.click({ force: true });
    await this.page.waitForTimeout(1500);
    const bootResult = await this.waitForBoot(bootTimeoutMs);
    if (bootResult.status === 'running') {
      await this.setProbePhase('playing');
      await this.ensureCleanGameplayViewport();
      if (settleMs > 0) {
        await this.page.waitForTimeout(settleMs);
      }
    }
    const shot = await this.captureShot('restore_preview_boot', { fullPage: bootResult.status !== 'running' });
    return {
      ok: bootResult.status === 'running',
      bootStatus: bootResult.status,
      bootError: bootResult.error || null,
      screenshot: shot,
      runtime: await this.inspectRuntime(),
    };
  }

  async reloadWithServerSave({ bootTimeoutMs = 45_000, settleMs = 3_000 } = {}) {
    if (!this.currentGameId) {
      throw new Error('No active gameId to reload save for');
    }
    const savesRes = await this.apiJson(
      'GET',
      `/api/v1/saves?gameId=${encodeURIComponent(this.currentGameId)}&offset=0&limit=5`,
    );
    if (!savesRes.ok) {
      return { ok: false, reason: 'list_saves_failed', status: savesRes.status, data: savesRes.data };
    }
    const items = savesRes.data?.items || [];
    if (!items.length) {
      return { ok: false, reason: 'no_server_saves_found' };
    }
    return this.openGame({
      gameId: this.currentGameId,
      coreId: this.currentCoreId || undefined,
      purpose: 'play',
      saveId: items[0].id,
      outDir: this.currentOutDir,
      bootTimeoutMs,
      settleMs,
      measureFpsMs: 0,
      dialogMode: this.dialogMode,
    });
  }

  async runSteps(steps, options = {}) {
    if (!Array.isArray(steps)) throw new Error('steps must be an array');
    const prevOutDir = this.currentOutDir;
    if (options.outDir) {
      this.currentOutDir = path.resolve(options.outDir);
      fs.mkdirSync(this.currentOutDir, { recursive: true });
    }
    const results = [];
    try {
      for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i];
      const op = step.op;
      if (op === 'click' || op === 'rclick' || op === 'dblclick') {
        const pt = await this.resolvePoint(step.x ?? 0.5, step.y ?? 0.5, Boolean(step.px));
        const button = op === 'rclick' ? 'right' : (step.button || 'left');
        const clickCount = op === 'dblclick' ? 2 : (step.clicks || 1);
        await this.page.mouse.click(pt.x, pt.y, { button, clickCount, delay: step.delayMs ?? 50 });
        results.push({ i, op, pt, button });
      } else if (op === 'move') {
        const pt = await this.resolvePoint(step.x ?? 0.5, step.y ?? 0.5, Boolean(step.px));
        await this.page.mouse.move(pt.x, pt.y);
        results.push({ i, op, pt });
      } else if (op === 'key') {
        if (step.focusCanvas !== false) {
          await this.focusCanvas();
        }
        const repeat = Math.max(1, Number(step.repeat) || 1);
        const intervalMs = Number(step.intervalMs) || 250;
        for (let r = 0; r < repeat; r += 1) {
          if (step.holdMs) {
            await this.page.keyboard.down(step.key);
            await this.page.waitForTimeout(Number(step.holdMs));
            await this.page.keyboard.up(step.key);
          } else {
            await this.page.keyboard.press(step.key);
          }
          if (r + 1 < repeat) await this.page.waitForTimeout(intervalMs);
        }
        results.push({ i, op, key: step.key, repeat, focusCanvas: step.focusCanvas !== false });
      } else if (op === 'type') {
        const text = String(step.text ?? '');
        const selector = typeof step.selector === 'string' && step.selector.trim() ? step.selector.trim() : null;
        let focusedSelector = null;
        if (selector) {
          // Search main page first, then game iframe, WITHOUT calling focusCanvas().
          const mainLoc = this.page.locator(selector).first();
          if (await mainLoc.isVisible().catch(() => false)) {
            await mainLoc.click({ timeout: 2000 }).catch(() => {});
            focusedSelector = `main:${selector}`;
          } else {
            const gameFrame = await this.getGameFrame();
            const frameLoc = gameFrame.locator(selector).first();
            if (await frameLoc.isVisible().catch(() => false)) {
              await frameLoc.click({ timeout: 2000 }).catch(() => {});
              focusedSelector = `iframe:${selector}`;
            }
          }
        }
        if (step.clear) {
          await this.page.keyboard.press('Control+A').catch(() => {});
          await this.page.keyboard.press('Backspace').catch(() => {});
        }
        if (text) {
          if (/[^\x20-\x7e]/.test(text)) {
            await this.page.keyboard.insertText(text);
          } else {
            await this.page.keyboard.type(text, { delay: step.delayMs ?? 20 });
          }
        }
        if (step.submit) {
          await this.page.keyboard.press('Enter');
        }
        results.push({ i, op, textLength: text.length, focusedSelector, submit: Boolean(step.submit) });
      } else if (op === 'advance') {
        const count = Math.max(1, Number(step.count) || 5);
        const intervalMs = Number(step.intervalMs) || 450;
        const mode = step.mode || 'click';
        const pt = mode === 'click'
          ? await this.resolvePoint(step.x ?? 0.5, step.y ?? 0.5, Boolean(step.px))
          : null;
        if (mode !== 'click') await this.focusCanvas();
        for (let c = 0; c < count; c += 1) {
          if (mode === 'click') await this.page.mouse.click(pt.x, pt.y, { delay: 40 });
          else if (mode === 'space') await this.page.keyboard.press('Space');
          else await this.page.keyboard.press('Enter');
          await this.page.waitForTimeout(intervalMs);
        }
        results.push({ i, op, count, mode });
      } else if (op === 'wait') {
        const ms = Math.max(0, Number(step.ms) || 1000);
        await this.page.waitForTimeout(ms);
        results.push({ i, op, ms });
      } else if (op === 'shot') {
        results.push({ i, op, shot: await this.captureShot(step.name, { fullPage: Boolean(step.fullPage) }) });
      } else if (op === 'fps') {
        results.push({ i, op, fps: await this.measureGameFps(step.durationMs || 2500) });
      } else if (op === 'dialog_mode') {
        this.dialogMode = step.mode === 'dismiss' ? 'dismiss' : 'accept';
        results.push({ i, op, mode: this.dialogMode });
      } else if (op === 'sync_save') {
        results.push({ i, op, sync: await this.syncSave(step.timeoutMs || 15_000) });
      } else if (op === 'restore_preview') {
        results.push({
          i, op,
          restored: await this.restorePreview({
            bootTimeoutMs: step.bootTimeoutMs || 45_000,
            settleMs: step.settleMs ?? 3_000,
          }),
        });
      } else if (op === 'reload_save') {
        results.push({
          i, op,
          reloaded: await this.reloadWithServerSave({
            bootTimeoutMs: step.bootTimeoutMs || 45_000,
            settleMs: step.settleMs ?? 3_000,
          }),
        });
      } else if (op === 'state') {
        results.push({ i, op, runtime: await this.inspectRuntime() });
      } else if (op === 'visual_audit') {
        results.push({
          i, op,
          audit: await this.auditCanvasVisual({
            maxWidth: step.maxWidth || 320,
            saveShotName: step.shotName || null,
          }),
        });
      } else if (op === 'stress_click') {
        results.push({
          i, op,
          stress: await this.stressClick({
            count: step.count ?? 25,
            intervalMs: step.intervalMs ?? 180,
            x: step.x ?? 0.5,
            y: step.y ?? 0.5,
            px: Boolean(step.px),
            menuToggle: Boolean(step.menuToggle),
            settleMs: step.settleMs ?? 500,
            shotPrefix: step.shotPrefix || null,
          }),
        });
      } else if (op === 'boot_probe') {
        results.push({ i, op, probe: await this.bootProbe({}) });
      } else {
        throw new Error(`Unsupported step op: "${op}"`);
      }
      }
    } finally {
      if (options.outDir) {
        this.currentOutDir = prevOutDir;
      }
    }

    return {
      ok: true,
      results,
      runtime: await this.inspectRuntime(),
      telemetry: this.getDiagnostics(),
    };
  }

  async composeContactSheet({
    shots = [],
    outPath = null,
    quality = 0.88,
    tileWidth = 800,
    tileHeight = 450,
  } = {}) {
    const specs = parseShotSpecs(shots).slice(0, 4);
    const loaded = [];
    for (const spec of specs) {
      const abs = path.resolve(spec.path);
      if (!fs.existsSync(abs)) continue;
      const buf = fs.readFileSync(abs);
      const ext = path.extname(abs).toLowerCase();
      const mime = ext === '.webp' ? 'image/webp' : (ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png');
      loaded.push({
        label: spec.label,
        path: abs,
        mime,
        base64: buf.toString('base64'),
      });
    }
    if (!loaded.length) {
      return { ok: false, reason: 'no_valid_shots', contact_sheet: null, tileCount: 0, tiles: [] };
    }

    const destPath = path.resolve(
      outPath || path.join(this.currentOutDir || '/tmp/retrom_playtest_shots', 'contact_sheet.webp'),
    );
    fs.mkdirSync(path.dirname(destPath), { recursive: true });

    const tw = Math.max(160, Number(tileWidth) || 800);
    const th = Math.max(90, Number(tileHeight) || 450);
    const clampedQuality = Math.max(0.5, Math.min(0.98, Number(quality) || 0.88));

    const dataUrl = await this.apiPage.evaluate(async ({ items, w, h, q }) => {
      const sheetW = w * 2;
      const sheetH = h * 2;
      const canvas = document.createElement('canvas');
      canvas.width = sheetW;
      canvas.height = sheetH;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#0b0f17';
      ctx.fillRect(0, 0, sheetW, sheetH);

      for (let i = 0; i < 4; i += 1) {
        const col = i % 2;
        const row = Math.floor(i / 2);
        const ox = col * w;
        const oy = row * h;

        ctx.fillStyle = '#111622';
        ctx.fillRect(ox + 1, oy + 1, w - 2, h - 2);

        const item = items[i];
        if (!item) continue;
        const bin = atob(item.base64);
        const bytes = new Uint8Array(bin.length);
        for (let k = 0; k < bin.length; k += 1) bytes[k] = bin.charCodeAt(k);
        const blob = new Blob([bytes], { type: item.mime });
        const bmp = await createImageBitmap(blob);
        const scale = Math.min((w - 2) / bmp.width, (h - 2) / bmp.height);
        const dw = Math.round(bmp.width * scale);
        const dh = Math.round(bmp.height * scale);
        const dx = ox + Math.floor((w - dw) / 2);
        const dy = oy + Math.floor((h - dh) / 2);
        ctx.drawImage(bmp, dx, dy, dw, dh);
        bmp.close?.();

        // Crisp top-left label badge
        const badgeText = String(item.label || `shot_${i + 1}`).slice(0, 32);
        ctx.font = 'bold 18px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
        const metrics = ctx.measureText(badgeText);
        const padX = 10;
        const padY = 6;
        const bw = Math.ceil(metrics.width) + padX * 2;
        const bh = 28;
        const bx = ox + 10;
        const by = oy + 10;
        ctx.fillStyle = 'rgba(10, 14, 24, 0.86)';
        ctx.fillRect(bx, by, bw, bh);
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.55)';
        ctx.lineWidth = 1;
        ctx.strokeRect(bx + 0.5, by + 0.5, bw - 1, bh - 1);
        ctx.fillStyle = '#f8fafc';
        ctx.textBaseline = 'middle';
        ctx.fillText(badgeText, bx + padX, by + Math.floor(bh / 2) + 1);
      }

      // Subtle 2x2 grid divider lines
      ctx.strokeStyle = '#263042';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(w, 0);
      ctx.lineTo(w, sheetH);
      ctx.moveTo(0, h);
      ctx.lineTo(sheetW, h);
      ctx.stroke();

      return canvas.toDataURL('image/webp', q);
    }, { items: loaded, w: tw, h: th, q: clampedQuality });

    const commaIdx = dataUrl.indexOf(',');
    const outBuf = Buffer.from(dataUrl.slice(commaIdx + 1), 'base64');
    fs.writeFileSync(destPath, outBuf);

    return {
      ok: true,
      contact_sheet: destPath,
      width: tw * 2,
      height: th * 2,
      bytes: outBuf.length,
      tileCount: loaded.length,
      tiles: loaded.map((l) => ({ label: l.label, path: l.path })),
    };
  }

  async runRecipe(recipe = {}) {
    const gameId = recipe.gameId || this.currentGameId;
    if (!gameId) {
      throw new Error('runRecipe requires gameId (in recipe or --game-id)');
    }
    const outDir = path.resolve(recipe.outDir || this.currentOutDir || `/tmp/retrom_recipe_${gameId}`);
    fs.mkdirSync(outDir, { recursive: true });

    const sheetCandidates = [];
    const pushShot = (label, shot) => {
      if (shot?.preferred_path) {
        sheetCandidates.push({ label, path: shot.preferred_path });
      }
    };

    const info = recipe.includeInfo === false
      ? null
      : await this.getGameInfo(gameId).catch((e) => ({ error: e.message }));

    const open = await this.openGame({
      gameId,
      coreId: recipe.coreId !== undefined ? recipe.coreId : undefined,
      purpose: recipe.purpose || 'auto',
      saveId: recipe.saveId,
      outDir,
      bootTimeoutMs: recipe.bootTimeoutMs ? Number(recipe.bootTimeoutMs) : 45_000,
      settleMs: recipe.settleMs !== undefined ? Number(recipe.settleMs) : 2_500,
      measureFpsMs: recipe.fpsMs !== undefined ? Number(recipe.fpsMs) : (recipe.measureFpsMs ?? 1_500),
      dialogMode: recipe.dialogMode || 'accept',
      probeToolbar: recipe.probeToolbar !== undefined ? Boolean(recipe.probeToolbar) : true,
      probeIntervalMs: recipe.probeIntervalMs ? Number(recipe.probeIntervalMs) : 800,
    });
    pushShot('01_boot', open.screenshot);

    let act = null;
    if (open.ok && Array.isArray(recipe.steps) && recipe.steps.length > 0) {
      act = await this.runSteps(recipe.steps);
      for (const r of act.results || []) {
        if (r.shot?.preferred_path) pushShot(r.shot.name || `step_${r.i}`, r.shot);
        if (r.audit?.screenshot?.preferred_path) pushShot(r.audit.screenshot.name || `audit_${r.i}`, r.audit.screenshot);
        if (r.stress?.screenshot?.preferred_path) pushShot(r.stress.screenshot.name || `stress_${r.i}`, r.stress.screenshot);
      }
    }

    let stress = null;
    if (open.ok && recipe.stressClick) {
      const sc = typeof recipe.stressClick === 'object' ? recipe.stressClick : {};
      stress = await this.stressClick({
        count: sc.count ?? 25,
        intervalMs: sc.intervalMs ?? 180,
        x: sc.x ?? 0.5,
        y: sc.y ?? 0.5,
        px: Boolean(sc.px),
        menuToggle: Boolean(sc.menuToggle),
        settleMs: sc.settleMs ?? 500,
        shotPrefix: sc.shotPrefix ?? '03_stress',
      });
      pushShot('03_after_stress', stress.screenshot);
    }

    let visualAudit = null;
    if (open.ok && recipe.visualAudit !== false) {
      const va = typeof recipe.visualAudit === 'object' ? recipe.visualAudit : {};
      visualAudit = await this.auditCanvasVisual({
        maxWidth: va.maxWidth ?? 320,
        saveShotName: va.shotName ?? '04_audit',
      });
      pushShot(va.shotName || '04_audit', visualAudit.screenshot);
    }

    const [longTasks, audioHealth, runtime] = await Promise.all([
      this.collectLongTasks(),
      this.collectAudioHealth(),
      this.inspectRuntime(),
    ]);
    const telemetry = this.getDiagnostics();

    // Pick up to 4 well-spaced screenshots for the 2x2 contact sheet
    let contactSheet = null;
    if (recipe.contactSheet !== false && sheetCandidates.length > 0) {
      let picked = sheetCandidates;
      if (sheetCandidates.length > 4) {
        picked = [
          sheetCandidates[0],
          sheetCandidates[1],
          sheetCandidates[sheetCandidates.length - 2],
          sheetCandidates[sheetCandidates.length - 1],
        ];
      }
      const sheetPath = typeof recipe.contactSheet === 'string'
        ? path.resolve(recipe.contactSheet)
        : path.join(outDir, 'contact_sheet.webp');
      const composed = await this.composeContactSheet({ shots: picked, outPath: sheetPath });
      if (composed?.ok) contactSheet = composed.contact_sheet;
    }

    if (recipe.closeAfter === true) {
      await this.closeRun();
    }

    const result = {
      ok: Boolean(open.ok && (!stress || stress.ok !== false)),
      gameId,
      outDir,
      info,
      open,
      act,
      stress,
      visualAudit,
      longTasks,
      audioHealth,
      gpu: this.getGpuTelemetry(),
      runtime,
      telemetry,
      screenshots: sheetCandidates,
      contact_sheet: contactSheet,
    };
    result.triage = classifyTriageResult(result);
    return result;
  }

  getDiagnostics() {
    const base = this.telemetry ? this.telemetry.getSummary() : {};
    const consoleErrorsSummary = [...this.consoleErrorMap.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 50);
    const consoleWarningsSummary = [...this.consoleWarnMap.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 50);
    const gpuValidationWarnings = [...this.gpuValidationWarnMap.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 50);
    const gpuValidationWarningCount = gpuValidationWarnings.reduce((sum, item) => sum + (item.count || 0), 0);
    return {
      gpu: this.getGpuTelemetry(),
      consoleErrorCount: base.consoleErrorCount || 0,
      consoleWarningCount: base.consoleWarningCount || 0,
      consoleDistinctErrorCount: this.consoleErrorMap.size,
      consoleDistinctWarningCount: this.consoleWarnMap.size,
      gpuValidationWarningCount,
      gpuValidationWarnings,
      pageErrorCount: base.pageErrorCount || 0,
      requestFailedCount: base.requestFailedCount || 0,
      httpErrorCount: base.httpErrorCount || 0,
      consoleErrorsSummary,
      consoleWarningsSummary,
      consoleErrors: this.consoleErrorSamples.slice(-30),
      consoleWarnings: this.consoleWarnSamples.slice(-30),
      pageErrors: (base.pageErrors || []).slice(-20),
      requestFailed: (base.requestFailed || []).slice(-20),
      httpErrors: (base.httpErrors || []).slice(-20),
      dialogs: this.dialogs.slice(-20),
      saveApiEvents: this.saveApiEvents.slice(-10),
      engineHighlights: this.engineHighlights.slice(-60),
      engineLogTotal: this.engineLogs.length,
    };
  }

  async shutdown() {
    await this.closeRun();
    try { this.telemetry?.detach(); } catch { /* ignore */ }
    try { await this.context?.close(); } catch { /* ignore */ }
    try { await this.session?.close(); } catch { /* ignore */ }
  }
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

async function runDaemon(args) {
  const sessionFile = path.resolve(args.session || '/tmp/retrom_playtest_session.json');
  const logPrefixes = typeof args['log-prefix'] === 'string'
    ? args['log-prefix'].split(',').map((s) => s.trim()).filter(Boolean)
    : undefined;
  const idleTimeoutMs = args['idle-ms'] ? Math.max(60_000, Number(args['idle-ms'])) : IDLE_TIMEOUT_MS;

  const harness = new PlaytestHarness({
    baseUrl: args['base-url'] || process.env.RETROM_PFB_URL || '',
    username: args.user || process.env.RETROM_USER || '',
    password: args.pass || process.env.RETROM_PASS || '',
    coreId: args.core || process.env.RETROM_CORE_ID || '',
    gpu: args.gpu || process.env.RETROM_PW_GPU || 'auto',
    viewport: args.viewport || '1280x720',
    logPrefixes,
    logAll: Boolean(args['log-all']),
  });

  const initInfo = await harness.init();
  let busy = Promise.resolve();
  let lastActivity = Date.now();
  let shuttingDown = false;

  const cleanupFile = () => {
    try { fs.unlinkSync(sessionFile); } catch { /* ignore */ }
  };

  const server = http.createServer((req, res) => {
    lastActivity = Date.now();
    const url = new URL(req.url || '/', 'http://127.0.0.1');

    const handle = async () => {
      const body = req.method === 'POST' ? await readJsonBody(req) : {};
      if (url.pathname === '/health') {
        const [longTasks, audioHealth] = await Promise.all([
          harness.collectLongTasks(),
          harness.collectAudioHealth(),
        ]);
        const diag = harness.getDiagnostics();
        return {
          ok: true,
          pid: process.pid,
          ...initInfo,
          defaultCoreId: harness.defaultCoreId || null,
          currentRunId: harness.currentRunId,
          currentGameId: harness.currentGameId,
          longTasks,
          audioHealth,
          consoleErrorCount: diag.consoleErrorCount,
          consoleWarningCount: diag.consoleWarningCount,
          pageErrorCount: diag.pageErrorCount,
          httpErrorCount: diag.httpErrorCount,
          requestFailedCount: diag.requestFailedCount,
          gpuValidationWarningCount: diag.gpuValidationWarningCount,
          gpuValidationWarnings: diag.gpuValidationWarnings,
          telemetry: diag,
          lastBootProbe: harness.lastBootProbe,
        };
      }
      if (url.pathname === '/info') return harness.getGameInfo(body.gameId);
      if (url.pathname === '/set-launch-scheme') return harness.setLaunchScheme(body.gameId, body.schemeId);
      if (url.pathname === '/open') return harness.openGame(body);
      if (url.pathname === '/boot-probe') return harness.bootProbe(body);
      if (url.pathname === '/stress-click') return harness.stressClick(body);
      if (url.pathname === '/visual-audit') return harness.auditCanvasVisual(body);
      if (url.pathname === '/compose-sheet') return harness.composeContactSheet(body);
      if (url.pathname === '/run-recipe') return harness.runRecipe(body);
      if (url.pathname === '/act') return harness.runSteps(body.steps || [], { outDir: body.outDir || null });
      if (url.pathname === '/fps') return harness.measureGameFps(body.durationMs || 2500);
      if (url.pathname === '/shot') {
        const prev = harness.currentOutDir;
        if (body.outDir) {
          harness.currentOutDir = path.resolve(body.outDir);
          fs.mkdirSync(harness.currentOutDir, { recursive: true });
        }
        try {
          return await harness.captureShot(body.name, { fullPage: Boolean(body.fullPage) });
        } finally {
          if (body.outDir) harness.currentOutDir = prev;
        }
      }
      if (url.pathname === '/sync-save') return harness.syncSave(body.timeoutMs || 15_000);
      if (url.pathname === '/restore-preview') return harness.restorePreview(body);
      if (url.pathname === '/reload-save') return harness.reloadWithServerSave(body);
      if (url.pathname === '/logs') {
        const [longTasks, audioHealth] = await Promise.all([
          harness.collectLongTasks(),
          harness.collectAudioHealth(),
        ]);
        const diag = harness.getDiagnostics();
        return {
          ok: true,
          currentRunId: harness.currentRunId,
          currentGameId: harness.currentGameId,
          gpu: harness.getGpuTelemetry(),
          longTasks,
          audioHealth,
          consoleErrorCount: diag.consoleErrorCount,
          consoleWarningCount: diag.consoleWarningCount,
          pageErrorCount: diag.pageErrorCount,
          gpuValidationWarningCount: diag.gpuValidationWarningCount,
          telemetry: diag,
          lastBootProbe: harness.lastBootProbe,
        };
      }
      if (url.pathname === '/state') {
        const [runtime, longTasks, audioHealth] = await Promise.all([
          harness.inspectRuntime(),
          harness.collectLongTasks(),
          harness.collectAudioHealth(),
        ]);
        const gpu = harness.getGpuTelemetry();
        const diag = harness.getDiagnostics();
        return {
          currentRunId: harness.currentRunId,
          currentGameId: harness.currentGameId,
          runtime,
          telemetry: diag,
          longTasks,
          audioHealth,
          lastBootProbe: harness.lastBootProbe,
          gpu: {
            gpu_mode: initInfo.gpu_mode,
            hardware_accelerated: initInfo.hardware_accelerated,
            webgl_renderer: initInfo.webgl_renderer,
            ...gpu,
          },
        };
      }
      if (url.pathname === '/close') return harness.closeRun();
      if (url.pathname === '/shutdown') {
        shuttingDown = true;
        setTimeout(async () => {
          cleanupFile();
          server.close();
          await harness.shutdown();
          process.exit(0);
        }, 50);
        return { ok: true, shuttingDown: true };
      }
      const err = new Error(`Unknown route: ${url.pathname}`);
      err.statusCode = 404;
      throw err;
    };

    busy = busy.then(async () => {
      try {
        const result = await handle();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(result, null, 2));
      } catch (err) {
        const code = err?.statusCode || 500;
        res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }, null, 2));
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const meta = {
    pid: process.pid,
    host: '127.0.0.1',
    port: addr.port,
    baseUrl: harness.baseUrl,
    defaultCoreId: harness.defaultCoreId || null,
    ...initInfo,
    startedAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  fs.writeFileSync(sessionFile, JSON.stringify(meta, null, 2), 'utf8');

  const idleTimer = setInterval(async () => {
    if (!shuttingDown && Date.now() - lastActivity > idleTimeoutMs) {
      shuttingDown = true;
      clearInterval(idleTimer);
      cleanupFile();
      server.close();
      await harness.shutdown();
      process.exit(0);
    }
  }, 30_000);
  idleTimer.unref();

  const onStop = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(idleTimer);
    cleanupFile();
    server.close();
    await harness.shutdown();
    process.exit(0);
  };
  process.once('SIGINT', onStop);
  process.once('SIGTERM', onStop);

  console.log(JSON.stringify({ status: 'listening', sessionFile, ...meta }));
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    process.exit(0);
  }
  runDaemon(args).catch((err) => {
    console.error(err instanceof Error ? err.stack : String(err));
    process.exit(1);
  });
}
