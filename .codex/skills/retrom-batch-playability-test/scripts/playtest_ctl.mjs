#!/usr/bin/env node
/**
 * Retrom Cross-Core Playability Test CLI Client & One-Shot Runner.
 *
 * Talks to a warm playtest_session.mjs daemon (recommended for batch testing),
 * or runs a standalone one-shot browser verification via `oneshot`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PlaytestHarness } from './playtest_session.mjs';

const __filename = fileURLToPath(import.meta.url);

function printHelp() {
  console.log(`Retrom Cross-Core Playability Test CLI

Usage:
  node ${path.basename(__filename)} <command> [options]

Daemon Commands (requires --session <file> or env RETROM_PLAYTEST_SESSION):
  health            Check session daemon health, GPU identity, LongTask, WebAudio & GPU warnings
  info              Fetch admin game metadata, launch schemes, platform options, and saves
                    (--game-id <id>)
  set-launch        Switch a game's launch scheme via PATCH /api/v1/admin/games/{id}
                    (--game-id <id> --scheme-id <id>)
  open              Create a Run, boot the game, capture 01_boot.webp, and measure initial FPS
                    (--game-id <id> [--core-id <core>] [--purpose auto|review|play]
                     [--save-id <id>] [--out-dir <dir>] [--boot-timeout 45000]
                     [--settle 3000] [--fps-ms 2000] [--dialog-mode accept|dismiss]
                     [--probe-toolbar] [--probe-interval 800])
  boot-probe        Probe A: measure boot/load LongTask starvation + top-toolbar click latency
                    ([--game-id <id>] [--probe-interval 800] [plus open options])
  stress-click      Probe B: high-frequency click burst with rAF FPS, stuck-black & frozen checks
                    ([--count 25] [--interval 180] [--x 0.5] [--y 0.5] [--px]
                     [--menu-toggle] [--settle-ms 500] [--shot-prefix <label>])
  visual-audit      Probe D: inspect current canvas for black/white/low-var, black-scene-lit-bottom,
                    repeated empty choice boxes, and 0-1px text edge clipping
                    ([--max-width 320] [--shot-name <label>])
  act               Execute a JSON array of interactive steps on the running game
                    (--steps '<json>' | --steps-file <path>)
  fps               Measure real in-frame rAF FPS + GPU renderer ([--duration 2500])
  shot              Capture canvas (or --full-page) PNG + quality-90 WebP + luma check
                    ([--name <label>] [--full-page])
  sync-save         Reveal Retrom HUD toolbar and click save/sync ([--timeout 15000])
  restore-preview   In review mode, click 恢复预览存档 and wait for fresh runtime boot
  reload-save       In play mode, start a fresh Run using the game's latest server save
  state / status    Dump current Retrom UI state, iframe/canvas info, LongTask, Audio & diagnostics
  logs              Dump diagnostics, GPU validation warnings, LongTask & WebAudio health
  close             Close current run cleanly (frees WASM memory, deletes temp Run)
  shutdown          Close session daemon and exit Chromium cleanly

One-Shot Command (no daemon required):
  oneshot           Launch Chromium, login, inspect, open game, run optional --steps, and exit
                    (--base-url <url> --game-id <id> [--user <u> --pass <p>]
                     [--core-id <core>] [--purpose auto|review|play] [--out-dir <dir>]
                     [--probe-toolbar] [--steps '<json>'] [--log-prefix <csv>] [--log-all] [--gpu auto])

Global Options:
  --out-json <path> Write JSON output to file in addition to stdout
  -h, --help        Show this help message
`);
}

export function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '-h' || token === '--help') {
      flags.help = true;
    } else if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i += 1;
      }
    } else {
      positionals.push(token);
    }
  }
  return { cmd: positionals[0] || '', positionals: positionals.slice(1), flags };
}

function readSession(sessionPath) {
  const abs = path.resolve(sessionPath || '/tmp/retrom_playtest_session.json');
  if (!fs.existsSync(abs)) {
    throw new Error(`Session file not found: ${abs}. Start playtest_session.mjs first.`);
  }
  return JSON.parse(fs.readFileSync(abs, 'utf8'));
}

async function callDaemon(sessionPath, route, body) {
  const meta = readSession(sessionPath);
  const url = `http://${meta.host}:${meta.port}${route}`;
  const method = body === undefined ? 'GET' : 'POST';
  const res = await fetch(url, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { ok: false, raw: text };
  }
  if (!res.ok) {
    console.error(JSON.stringify(data, null, 2));
    process.exit(1);
  }
  return data;
}

function parseSteps(flags) {
  if (flags['steps-file']) {
    return JSON.parse(fs.readFileSync(path.resolve(flags['steps-file']), 'utf8'));
  }
  if (flags.steps) {
    return JSON.parse(flags.steps);
  }
  return [];
}

export function buildOpenPayload(flags) {
  return {
    gameId: flags['game-id'],
    ...(flags['core-id'] !== undefined ? { coreId: flags['core-id'] } : {}),
    purpose: flags.purpose || 'auto',
    ...(flags['save-id'] ? { saveId: flags['save-id'] } : {}),
    outDir: flags['out-dir'],
    bootTimeoutMs: flags['boot-timeout'] ? Number(flags['boot-timeout']) : 45_000,
    settleMs: flags.settle !== undefined ? Number(flags.settle) : 3_000,
    measureFpsMs: flags['fps-ms'] !== undefined ? Number(flags['fps-ms']) : 2_000,
    dialogMode: flags['dialog-mode'] || 'accept',
    probeToolbar: Boolean(flags['probe-toolbar']),
    probeIntervalMs: flags['probe-interval'] ? Number(flags['probe-interval']) : 800,
  };
}

export function buildStressClickPayload(flags) {
  return {
    count: flags.count !== undefined ? Number(flags.count) : 25,
    intervalMs: flags.interval !== undefined ? Number(flags.interval) : 180,
    x: flags.x !== undefined ? Number(flags.x) : 0.5,
    y: flags.y !== undefined ? Number(flags.y) : 0.5,
    px: Boolean(flags.px),
    menuToggle: Boolean(flags['menu-toggle']),
    settleMs: flags['settle-ms'] !== undefined ? Number(flags['settle-ms']) : 500,
    shotPrefix: typeof flags['shot-prefix'] === 'string' ? flags['shot-prefix'] : null,
  };
}

export function buildVisualAuditPayload(flags) {
  return {
    maxWidth: flags['max-width'] !== undefined ? Number(flags['max-width']) : 320,
    saveShotName: typeof flags['shot-name'] === 'string' ? flags['shot-name'] : null,
  };
}

async function main() {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || !cmd || cmd === 'help') {
    printHelp();
    process.exit(0);
  }

  const sessionPath = flags.session || process.env.RETROM_PLAYTEST_SESSION;

  let output;
  switch (cmd) {
    case 'health':
      output = await callDaemon(sessionPath, '/health');
      break;
    case 'info':
      if (!flags['game-id']) throw new Error('--game-id is required');
      output = await callDaemon(sessionPath, '/info', { gameId: flags['game-id'] });
      break;
    case 'set-launch':
      if (!flags['game-id'] || !flags['scheme-id']) throw new Error('--game-id and --scheme-id are required');
      output = await callDaemon(sessionPath, '/set-launch-scheme', {
        gameId: flags['game-id'],
        schemeId: flags['scheme-id'],
      });
      break;
    case 'open':
      if (!flags['game-id']) throw new Error('--game-id is required');
      output = await callDaemon(sessionPath, '/open', buildOpenPayload(flags));
      break;
    case 'boot-probe':
      output = await callDaemon(
        sessionPath,
        '/boot-probe',
        flags['game-id'] ? { ...buildOpenPayload(flags), probeToolbar: true } : {},
      );
      break;
    case 'stress-click':
      output = await callDaemon(sessionPath, '/stress-click', buildStressClickPayload(flags));
      break;
    case 'visual-audit':
      output = await callDaemon(sessionPath, '/visual-audit', buildVisualAuditPayload(flags));
      break;
    case 'act':
      output = await callDaemon(sessionPath, '/act', { steps: parseSteps(flags) });
      break;
    case 'fps':
      output = await callDaemon(sessionPath, '/fps', {
        durationMs: flags.duration ? Number(flags.duration) : 2_500,
      });
      break;
    case 'shot':
      output = await callDaemon(sessionPath, '/shot', {
        name: flags.name || `shot_${Date.now()}`,
        fullPage: Boolean(flags['full-page']),
      });
      break;
    case 'sync-save':
      output = await callDaemon(sessionPath, '/sync-save', {
        timeoutMs: flags.timeout ? Number(flags.timeout) : 15_000,
      });
      break;
    case 'restore-preview':
      output = await callDaemon(sessionPath, '/restore-preview', {
        bootTimeoutMs: flags['boot-timeout'] ? Number(flags['boot-timeout']) : 45_000,
        settleMs: flags.settle !== undefined ? Number(flags.settle) : 3_000,
      });
      break;
    case 'reload-save':
      output = await callDaemon(sessionPath, '/reload-save', {
        bootTimeoutMs: flags['boot-timeout'] ? Number(flags['boot-timeout']) : 45_000,
        settleMs: flags.settle !== undefined ? Number(flags.settle) : 3_000,
      });
      break;
    case 'state':
    case 'status':
      output = await callDaemon(sessionPath, '/state', {});
      break;
    case 'logs':
      output = await callDaemon(sessionPath, '/logs', {});
      break;
    case 'close':
      output = await callDaemon(sessionPath, '/close', {});
      break;
    case 'shutdown':
      output = await callDaemon(sessionPath, '/shutdown', {});
      break;
    case 'oneshot': {
      const baseUrl = flags['base-url'] || process.env.RETROM_PFB_URL;
      const username = flags.user || process.env.RETROM_USER;
      const password = flags.pass || process.env.RETROM_PASS;
      if (!baseUrl || !flags['game-id']) {
        throw new Error('oneshot requires --base-url and --game-id (plus --user/--pass if auth needed)');
      }
      const logPrefixes = typeof flags['log-prefix'] === 'string'
        ? flags['log-prefix'].split(',').map((s) => s.trim()).filter(Boolean)
        : undefined;
      const harness = new PlaytestHarness({
        baseUrl,
        username,
        password,
        coreId: flags['core-id'] || '',
        gpu: flags.gpu || process.env.RETROM_PW_GPU || 'auto',
        viewport: flags.viewport || '1280x720',
        logPrefixes,
        logAll: Boolean(flags['log-all']),
      });
      try {
        const initInfo = await harness.init();
        const info = await harness.getGameInfo(flags['game-id']).catch((e) => ({ error: e.message }));
        const open = await harness.openGame(buildOpenPayload(flags));
        const steps = parseSteps(flags);
        const act = open.ok && steps.length ? await harness.runSteps(steps) : null;
        output = { init: initInfo, info, open, act };
      } finally {
        await harness.shutdown();
      }
      break;
    }
    default:
      console.error(`Unknown command: "${cmd}". Run with --help for usage.`);
      process.exit(2);
  }

  if (flags['out-json']) {
    const outPath = path.resolve(flags['out-json']);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(output, null, 2), 'utf8');
  }
  console.log(JSON.stringify(output, null, 2));
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.stack : String(err));
    process.exit(1);
  });
}
