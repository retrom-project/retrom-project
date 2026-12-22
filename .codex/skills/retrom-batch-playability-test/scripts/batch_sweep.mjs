#!/usr/bin/env node
/**
 * L0 Zero-Token Automated Batch Playability Sweep CLI.
 *
 * Runs completely unattended with ZERO LLM calls:
 *   - Optional up-front Probe E (`preflight_scan.mjs`) when `--raw-dir` is given
 *   - Starts & cleanly shuts down its own headless Chromium PlaytestHarness
 *   - Per game: info -> boot-probe (open --probe-toolbar) -> heuristic logo/OP advance ->
 *     stress-click -> visual-audit -> health/logs -> 2x2 contact_sheet.webp -> close
 *   - Writes full per-game details to <out-dir>/<game-id>/detail.json and a compact
 *     <out-dir>/triage.json categorizing each game as CLEAN | WARN_NEEDS_REVIEW | FAIL.
 *   - Prints ONLY a short summary table to stdout.
 *
 * Usage:
 *   node batch_sweep.mjs --manifest <json> | --game-ids <id1,id2> \
 *     --base-url <url> --user <u> --pass <p> --out-dir <dir> \
 *     [--raw-dir <dir>] [--core <core>] [--core-repo <path>] \
 *     [--gpu auto] [--boot-timeout 45000] [--skip-stress] [--skip-visual]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PlaytestHarness } from './playtest_session.mjs';
import { scanPreflight } from './preflight_scan.mjs';
import { classifyTriageResult } from './probe_helpers.mjs';

const __filename = fileURLToPath(import.meta.url);

export function printHelp() {
  console.log(`Retrom L0 Zero-Token Automated Batch Playability Sweep

Usage:
  node ${path.basename(__filename)} (--manifest <json> | --game-ids <id1,id2>) \\
    --base-url <url> --user <u> --pass <p> --out-dir <dir> [options]

Options:
  --manifest <json>       Manifest JSON (array or {games|items:[...]}) with game_id/gameId/id
  --game-ids <csv>        Comma-separated list of Retrom game IDs (alternative to --manifest)
  --base-url <url>        Retrom PFB base URL (or env RETROM_PFB_URL)
  --user <username>       Retrom login username (or env RETROM_USER)
  --pass <password>       Retrom login password (or env RETROM_PASS)
  --out-dir <dir>         Output directory for per-game artifacts and triage.json
  --raw-dir <dir>         Optional raw ZIP directory; auto-runs preflight_scan.mjs once up front
  --core <coreId>         Optional core ID (used for preflight blind-spot filtering & run creation)
  --core-repo <path>      Optional core repository path for preflight static-scan integration
  --gpu <mode>            auto | egl | vulkan | none (default: auto)
  --viewport <WxH>        Browser viewport (default: 1280x720)
  --boot-timeout <ms>     Per-game boot timeout in ms (default: 45000)
  --settle <ms>           Post-boot settle time in ms (default: 2000)
  --fps-ms <ms>           Initial FPS sampling window in ms (default: 1500)
  --stress-count <n>      Clicks during stress-click (default: 20)
  --stress-interval <ms>  Click interval during stress-click (default: 180)
  --menu-toggle           Include right-click/Esc menu toggle during stress-click
  --skip-stress           Skip Probe B stress-click
  --skip-visual           Skip Probe D visual-audit
  --limit <n>             Cap number of games processed (0 = unlimited)
  -h, --help              Show this help message
`);
}

export function parseArgs(argv) {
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
    }
  }
  return flags;
}

/**
 * Load game targets from a manifest file (array or {games|items}) or --game-ids CSV.
 */
export function loadSweepTargets({ manifestPath = '', gameIdsCsv = '', limit = 0 } = {}) {
  const targets = [];
  if (manifestPath) {
    const raw = JSON.parse(fs.readFileSync(path.resolve(manifestPath), 'utf8'));
    const list = Array.isArray(raw)
      ? raw
      : (Array.isArray(raw?.games) ? raw.games : (Array.isArray(raw?.items) ? raw.items : []));
    for (const row of list) {
      if (!row || typeof row !== 'object') continue;
      const gameId = row.game_id || row.gameId || row.id || null;
      if (!gameId) continue;
      // Skip entries explicitly marked as failed import with no playable game_id
      if (row.import_status && row.import_status !== 'ok' && row.import_status !== 'imported' && row.import_status !== 'published') {
        continue;
      }
      targets.push({
        gameId: String(gameId),
        title: row.title || row.name || row.filename || String(gameId),
        filename: row.filename || null,
        coreId: row.core_id || row.coreId || undefined,
      });
    }
  } else if (gameIdsCsv) {
    for (const id of String(gameIdsCsv).split(',').map((s) => s.trim()).filter(Boolean)) {
      targets.push({ gameId: id, title: id, filename: null, coreId: undefined });
    }
  }
  return limit > 0 ? targets.slice(0, limit) : targets;
}

/**
 * Heuristic logo/OP splash advance: sends conservative Enter/Space/center-click inputs
 * until the canvas reaches a stable non-black/non-white frame or maxTries is hit.
 */
async function heuristicLogoAdvance(harness, { maxTries = 6, waitMs = 650 } = {}) {
  const inputs = [
    { op: 'click', x: 0.5, y: 0.5 },
    { op: 'key', key: 'Enter' },
    { op: 'click', x: 0.5, y: 0.5 },
    { op: 'key', key: 'Space' },
    { op: 'click', x: 0.5, y: 0.5 },
    { op: 'key', key: 'Enter' },
  ];
  let initialHash = null;
  let prevHash = null;
  let lastProbe = null;
  let stableNonBlankCount = 0;
  let tries = 0;

  for (let i = 0; i < Math.min(maxTries, inputs.length); i += 1) {
    const probe = await harness.auditCanvasVisual({ maxWidth: 160 }).catch(() => ({ ok: false }));
    lastProbe = probe;
    if (i === 0 && probe.ok) initialHash = probe.pixelHash || null;
    const isBlank = !probe.ok || probe.isAllBlack || probe.isAllWhite || probe.isLowVariance || (typeof probe.lumaMean === 'number' && probe.lumaMean < 0.05);
    if (!isBlank && probe.pixelHash && probe.pixelHash === prevHash) {
      stableNonBlankCount += 1;
      if (stableNonBlankCount >= 1) break;
    } else {
      stableNonBlankCount = 0;
    }
    prevHash = probe.pixelHash || null;

    const act = inputs[i];
    try {
      await harness.runSteps([act, { op: 'wait', ms: waitMs }]);
    } catch {
      break;
    }
    tries += 1;
  }

  const finalProbe = await harness.auditCanvasVisual({ maxWidth: 160 }).catch(() => lastProbe || { ok: false });
  const finalHash = finalProbe?.ok ? (finalProbe.pixelHash || null) : null;
  const finalLuma = finalProbe?.ok && typeof finalProbe.lumaMean === 'number' ? finalProbe.lumaMean : null;
  const unchangedFromBoot = Boolean(initialHash && finalHash && initialHash === finalHash);
  const unchangedOnDarkScreen = Boolean(unchangedFromBoot && finalLuma !== null && finalLuma < 0.08);

  const shot = await harness.captureShot('02_gameplay', { fullPage: false }).catch(() => null);
  return {
    tries,
    unchangedFromBoot,
    unchangedOnDarkScreen,
    finalLumaMean: finalLuma,
    screenshot: shot,
  };
}

export function formatSummaryTable(triage) {
  const lines = [];
  const counts = triage.counts || {};
  lines.push(
    `Batch Sweep Complete: ${triage.totalGames} games | ` +
    `CLEAN=${counts.CLEAN || 0} WARN=${counts.WARN_NEEDS_REVIEW || 0} FAIL=${counts.FAIL || 0}`,
  );
  lines.push(`Triage JSON: ${triage.triagePath || '(in-memory)'}`);
  if (triage.preflightPath) {
    lines.push(`Preflight JSON: ${triage.preflightPath} (blindSpots=${(triage.coreRelevantBlindSpots || []).length})`);
  }
  lines.push('');
  lines.push('VERDICT           | GAME_ID      | BOOT_MS | FPS(B/S)    | MAX_LT | REASONS');
  lines.push('------------------+--------------+---------+-------------+--------+-------------------------------');
  for (const row of triage.games || []) {
    const v = String(row.verdict || '?').padEnd(17);
    const gid = String(row.gameId || '').slice(0, 12).padEnd(12);
    const bms = String(row.metrics?.bootMs ?? '-').padStart(7);
    const fpsStr = `${row.metrics?.bootFpsAvg ?? '-'}/${row.metrics?.stressFpsAvg ?? '-'}`.padEnd(11);
    const lt = String(row.metrics?.maxLongTaskMs ?? '-').padStart(6);
    const r = (row.reasons || []).slice(0, 3).join('; ') || '-';
    lines.push(`${v} | ${gid} | ${bms} | ${fpsStr} | ${lt} | ${r}`);
  }
  return lines.join('\n');
}

export async function runBatchSweep(options = {}) {
  const outDir = path.resolve(options.outDir || `/tmp/retrom_batch_sweep_${Date.now()}`);
  fs.mkdirSync(outDir, { recursive: true });

  const targets = options.targets || loadSweepTargets({
    manifestPath: options.manifestPath,
    gameIdsCsv: options.gameIdsCsv,
    limit: Number(options.limit || 0),
  });
  if (!targets.length) {
    throw new Error('No games to sweep. Provide --manifest <json> or --game-ids <id1,id2>.');
  }

  let preflightPath = null;
  let coreRelevantBlindSpots = [];
  if (options.rawDir) {
    const preflight = await scanPreflight({
      dir: options.rawDir,
      core: options.core || '',
      coreRepo: options.coreRepo || '',
    });
    preflightPath = path.join(outDir, 'preflight.json');
    fs.writeFileSync(preflightPath, `${JSON.stringify(preflight, null, 2)}\n`, 'utf8');
    coreRelevantBlindSpots = preflight.coreRelevantBlindSpots || [];
  }

  const harness = new PlaytestHarness({
    baseUrl: options.baseUrl,
    username: options.username || '',
    password: options.password || '',
    coreId: options.core || '',
    gpu: options.gpu || process.env.RETROM_PW_GPU || 'auto',
    viewport: options.viewport || '1280x720',
  });

  const triageGames = [];
  let initInfo = null;

  try {
    initInfo = await harness.init();
    for (let idx = 0; idx < targets.length; idx += 1) {
      const target = targets[idx];
      const safeId = target.gameId.replace(/[^a-zA-Z0-9._-]+/g, '_');
      const gameDir = path.join(outDir, safeId);
      fs.mkdirSync(gameDir, { recursive: true });

      const detail = {
        index: idx + 1,
        gameId: target.gameId,
        title: target.title,
        filename: target.filename,
        startedAt: new Date().toISOString(),
        info: null,
        open: null,
        advance: null,
        stress: null,
        visualAudit: null,
        longTasks: null,
        audioHealth: null,
        telemetry: null,
        contact_sheet: null,
        error: null,
      };

      const sheetShots = [];

      try {
        detail.info = await harness.getGameInfo(target.gameId).catch((e) => ({ error: e.message }));
        detail.open = await harness.openGame({
          gameId: target.gameId,
          coreId: target.coreId || options.core || undefined,
          purpose: 'auto',
          outDir: gameDir,
          bootTimeoutMs: Number(options.bootTimeoutMs || 45_000),
          settleMs: Number(options.settleMs ?? 2_000),
          measureFpsMs: Number(options.fpsMs ?? 1_500),
          probeToolbar: true,
        });
        if (detail.open?.screenshot?.preferred_path) {
          sheetShots.push({ label: '01_boot', path: detail.open.screenshot.preferred_path });
        }

        if (detail.open?.ok) {
          detail.advance = await heuristicLogoAdvance(harness);
          if (detail.advance?.screenshot?.preferred_path) {
            sheetShots.push({ label: '02_gameplay', path: detail.advance.screenshot.preferred_path });
          }

          if (!options.skipStress) {
            detail.stress = await harness.stressClick({
              count: Number(options.stressCount ?? 20),
              intervalMs: Number(options.stressIntervalMs ?? 180),
              x: 0.5,
              y: 0.5,
              menuToggle: Boolean(options.menuToggle),
              settleMs: 500,
              shotPrefix: '03_stress',
            });
            if (detail.stress?.screenshot?.preferred_path) {
              sheetShots.push({ label: '03_after_stress', path: detail.stress.screenshot.preferred_path });
            }
          }

          if (!options.skipVisual) {
            detail.visualAudit = await harness.auditCanvasVisual({
              maxWidth: 320,
              saveShotName: '04_audit',
            });
            if (detail.visualAudit?.screenshot?.preferred_path) {
              sheetShots.push({ label: '04_audit', path: detail.visualAudit.screenshot.preferred_path });
            }
          }
        }

        const [longTasks, audioHealth] = await Promise.all([
          harness.collectLongTasks(),
          harness.collectAudioHealth(),
        ]);
        detail.longTasks = longTasks;
        detail.audioHealth = audioHealth;
        detail.telemetry = harness.getDiagnostics();

        if (sheetShots.length > 0) {
          const sheetOut = path.join(gameDir, 'contact_sheet.webp');
          const composed = await harness.composeContactSheet({
            shots: sheetShots.slice(0, 4),
            outPath: sheetOut,
          });
          if (composed?.ok) {
            detail.contact_sheet = composed.contact_sheet;
          }
        }
      } catch (err) {
        detail.error = err instanceof Error ? err.message : String(err);
      } finally {
        await harness.closeRun().catch(() => {});
      }

      detail.finishedAt = new Date().toISOString();
      const classified = classifyTriageResult(detail);
      detail.triage = classified;

      const detailPath = path.join(gameDir, 'detail.json');
      fs.writeFileSync(detailPath, `${JSON.stringify(detail, null, 2)}\n`, 'utf8');

      triageGames.push({
        index: idx + 1,
        gameId: target.gameId,
        title: detail.info?.game?.title || target.title,
        filename: target.filename,
        verdict: classified.verdict,
        reasons: classified.reasons,
        metrics: classified.metrics,
        contact_sheet: detail.contact_sheet,
        detail_json: detailPath,
      });
    }
  } finally {
    await harness.shutdown();
  }

  const counts = { CLEAN: 0, WARN_NEEDS_REVIEW: 0, FAIL: 0 };
  for (const g of triageGames) {
    counts[g.verdict] = (counts[g.verdict] || 0) + 1;
  }

  const triagePath = path.join(outDir, 'triage.json');
  const triage = {
    sweptAt: new Date().toISOString(),
    baseUrl: options.baseUrl,
    gpu: initInfo?.gpu || null,
    preflightPath,
    coreRelevantBlindSpots,
    totalGames: triageGames.length,
    counts,
    triagePath,
    games: triageGames,
  };
  fs.writeFileSync(triagePath, `${JSON.stringify(triage, null, 2)}\n`, 'utf8');
  return triage;
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  if (flags.help) {
    printHelp();
    process.exit(0);
  }
  const baseUrl = flags['base-url'] || process.env.RETROM_PFB_URL;
  if (!baseUrl) {
    console.error('Error: --base-url (or RETROM_PFB_URL) is required.');
    process.exit(2);
  }
  if (!flags.manifest && !flags['game-ids']) {
    console.error('Error: --manifest <json> or --game-ids <id1,id2> is required.');
    process.exit(2);
  }

  const triage = await runBatchSweep({
    manifestPath: typeof flags.manifest === 'string' ? flags.manifest : '',
    gameIdsCsv: typeof flags['game-ids'] === 'string' ? flags['game-ids'] : '',
    baseUrl,
    username: flags.user || process.env.RETROM_USER || '',
    password: flags.pass || process.env.RETROM_PASS || '',
    outDir: flags['out-dir'],
    rawDir: typeof flags['raw-dir'] === 'string' ? flags['raw-dir'] : '',
    core: typeof flags.core === 'string' ? flags.core : '',
    coreRepo: typeof flags['core-repo'] === 'string' ? flags['core-repo'] : '',
    gpu: flags.gpu || process.env.RETROM_PW_GPU || 'auto',
    viewport: flags.viewport || '1280x720',
    bootTimeoutMs: flags['boot-timeout'] ? Number(flags['boot-timeout']) : 45_000,
    settleMs: flags.settle !== undefined ? Number(flags.settle) : 2_000,
    fpsMs: flags['fps-ms'] !== undefined ? Number(flags['fps-ms']) : 1_500,
    stressCount: flags['stress-count'] !== undefined ? Number(flags['stress-count']) : 20,
    stressIntervalMs: flags['stress-interval'] !== undefined ? Number(flags['stress-interval']) : 180,
    menuToggle: Boolean(flags['menu-toggle']),
    skipStress: Boolean(flags['skip-stress']),
    skipVisual: Boolean(flags['skip-visual']),
    limit: flags.limit ? Number(flags.limit) : 0,
  });

  console.log(formatSummaryTable(triage));
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.stack : String(err));
    process.exit(1);
  });
}
