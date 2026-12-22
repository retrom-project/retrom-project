import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import {
  classifyGpuValidationWarning,
  buildGpuTelemetry,
  aggregateLongTaskSnapshots,
  computeLongTaskDelta,
  aggregateAudioSnapshots,
  summarizeLatencies,
  evaluateStressClickSamples,
  computeVisualAuditFromRgba,
  buildInitProbeScript,
  parseShotSpecs,
  classifyTriageResult,
  summarizeCliOutput,
} from './probe_helpers.mjs';
import {
  readZipCentralDirectory,
  isStandardRuntimeDll,
  classifyGameEntries,
  buildFeatureCoverageMatrix,
  buildCompactPreflightSummary,
  scanPreflight,
  parseArgs as parsePreflightArgs,
} from './preflight_scan.mjs';
import {
  parseArgs as parseCtlArgs,
  buildOpenPayload,
  buildActPayload,
  buildStressClickPayload,
  buildVisualAuditPayload,
  buildContactSheetPayload,
  buildRecipePayload,
} from './playtest_ctl.mjs';
import {
  parseArgs as parseSweepArgs,
  loadSweepTargets,
  formatSummaryTable,
} from './batch_sweep.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Helper: Build a synthetic uncompressed ZIP32 or ZIP64 buffer in memory
 * so we can test readZipCentralDirectory without external zip binaries.
 */
function buildSyntheticZip(files, { forceZip64 = false } = {}) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const f of files) {
    const nameBytes = Buffer.isBuffer(f.nameBytes)
      ? f.nameBytes
      : Buffer.from(f.name, 'utf8');
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data || '');
    const flags = f.flags !== undefined ? f.flags : (Buffer.isBuffer(f.nameBytes) ? 0 : 0x0800);
    const declaredSize = f.declaredSize !== undefined ? f.declaredSize : data.length;
    const useZip64Entry = forceZip64 || declaredSize > 0xffffffff;

    // Local file header (30 bytes + name)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(useZip64Entry ? 45 : 20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(0, 8); // store
    lfh.writeUInt32LE(0, 14); // crc32 unused by CD-only reader
    lfh.writeUInt32LE(useZip64Entry ? 0xffffffff : data.length, 18);
    lfh.writeUInt32LE(useZip64Entry ? 0xffffffff : data.length, 22);
    lfh.writeUInt16LE(nameBytes.length, 26);
    lfh.writeUInt16LE(0, 28);
    localParts.push(lfh, nameBytes, data);

    // Optional ZIP64 extra field (0x0001) on CD entry
    let extra = Buffer.alloc(0);
    if (useZip64Entry) {
      extra = Buffer.alloc(20);
      extra.writeUInt16LE(0x0001, 0);
      extra.writeUInt16LE(16, 2);
      extra.writeBigUInt64LE(BigInt(declaredSize), 4);
      extra.writeBigUInt64LE(BigInt(data.length), 12);
    }

    // Central directory file header (46 bytes + name + extra)
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(useZip64Entry ? 45 : 20, 4);
    cd.writeUInt16LE(useZip64Entry ? 45 : 20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt32LE(useZip64Entry ? 0xffffffff : data.length, 20);
    cd.writeUInt32LE(useZip64Entry ? 0xffffffff : declaredSize, 24);
    cd.writeUInt16LE(nameBytes.length, 28);
    cd.writeUInt16LE(extra.length, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBytes, extra);

    offset += lfh.length + nameBytes.length + data.length;
  }

  const cdOffset = offset;
  const cdBuf = Buffer.concat(cdParts);
  const cdSize = cdBuf.length;
  const parts = [...localParts, cdBuf];

  if (forceZip64) {
    const zip64EocdOffset = cdOffset + cdSize;
    const z64 = Buffer.alloc(56);
    z64.writeUInt32LE(0x06064b50, 0);
    z64.writeBigUInt64LE(44n, 4);
    z64.writeUInt16LE(45, 12);
    z64.writeUInt16LE(45, 14);
    z64.writeUInt32LE(0, 16);
    z64.writeUInt32LE(0, 20);
    z64.writeBigUInt64LE(BigInt(files.length), 24);
    z64.writeBigUInt64LE(BigInt(files.length), 32);
    z64.writeBigUInt64LE(BigInt(cdSize), 40);
    z64.writeBigUInt64LE(BigInt(cdOffset), 48);

    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0);
    loc.writeUInt32LE(0, 4);
    loc.writeBigUInt64LE(BigInt(zip64EocdOffset), 8);
    loc.writeUInt32LE(1, 16);

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0xffff, 8);
    eocd.writeUInt16LE(0xffff, 10);
    eocd.writeUInt32LE(0xffffffff, 12);
    eocd.writeUInt32LE(0xffffffff, 16);
    eocd.writeUInt16LE(0, 20);
    parts.push(z64, loc, eocd);
  } else {
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(files.length, 8);
    eocd.writeUInt16LE(files.length, 10);
    eocd.writeUInt32LE(cdSize, 12);
    eocd.writeUInt32LE(cdOffset, 16);
    eocd.writeUInt16LE(0, 20);
    parts.push(eocd);
  }

  return Buffer.concat(parts);
}

function makeRgba(width, height, fillFn) {
  const buf = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a = 255] = fillFn(x, y);
      const off = (y * width + x) * 4;
      buf[off] = r;
      buf[off + 1] = g;
      buf[off + 2] = b;
      buf[off + 3] = a;
    }
  }
  return buf;
}

// ---------------------------------------------------------------------------
// 1. Syntax checks across all scripts in the skill
// ---------------------------------------------------------------------------

test('node --check passes on all .mjs scripts in skill', async () => {
  const files = fs.readdirSync(__dirname).filter((f) => f.endsWith('.mjs'));
  assert.ok(files.length >= 4);
  for (const f of files) {
    const full = path.join(__dirname, f);
    await execFileAsync(process.execPath, ['--check', full]);
  }
});

test('buildInitProbeScript produces syntactically valid JS', () => {
  const src = buildInitProbeScript();
  assert.equal(typeof src, 'string');
  assert.ok(src.includes('PerformanceObserver'));
  assert.ok(src.includes('AudioBufferSourceNode'));
  assert.ok(src.includes('computeVisualAuditFromRgba'));
  // Validate JS syntax via Function constructor (does not execute)
  assert.doesNotThrow(() => new Function(src));
});

// ---------------------------------------------------------------------------
// 2. Probe A & C: GPU / LongTask / Audio classifiers and aggregators
// ---------------------------------------------------------------------------

test('classifyGpuValidationWarning matches WebGL, wgpu, GL_ and shader/pipeline warnings only', () => {
  assert.equal(classifyGpuValidationWarning('WebGL: INVALID_OPERATION: uniformMatrix4fv: location not for current program')?.category, 'webgl');
  assert.equal(classifyGpuValidationWarning('wgpu validation error: texture format mismatch in render pass')?.category, 'wgpu');
  assert.equal(classifyGpuValidationWarning('GL_INVALID_ENUM detected during upload')?.category, 'gl_error');
  assert.equal(classifyGpuValidationWarning('Fragment shader compilation failed: uniform mismatch')?.category, 'shader_pipeline');
  assert.equal(classifyGpuValidationWarning('Normal gameplay log: loaded chapter 2'), null);
  assert.equal(classifyGpuValidationWarning('User clicked save button'), null);
});

test('buildGpuTelemetry explicitly flags SwiftShader vs hardware acceleration and populates fallbackReason', () => {
  const sw = buildGpuTelemetry({
    gpuMode: 'swiftshader',
    requestedGpu: 'auto',
    dri: { available: false, device: '/dev/dri/renderD128', reason: 'ENOENT: no such file' },
    webgl: { vendor: 'Google Inc.', renderer: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)))', isSoftware: true },
  });
  assert.equal(sw.isSwiftShader, true);
  assert.equal(sw.hardwareAccelerated, false);
  assert.equal(sw.webglVendor, 'Google Inc.');
  assert.ok(sw.fallbackReason && sw.fallbackReason.includes('/dev/dri/renderD128'));

  const hw = buildGpuTelemetry({
    gpuMode: 'egl',
    requestedGpu: 'auto',
    hardwareAccelerated: true,
    webgl: { vendor: 'Intel', renderer: 'ANGLE (Intel, Mesa Intel(R) UHD Graphics, OpenGL ES 3.2)', isSoftware: false },
  });
  assert.equal(hw.isSwiftShader, false);
  assert.equal(hw.hardwareAccelerated, true);
  assert.equal(hw.fallbackReason, null);
  assert.ok(hw.webglRenderer.includes('Intel'));
});

test('aggregateLongTaskSnapshots ignores sameOriginChild, deduplicates identical entries, and computeLongTaskDelta isolates window max', () => {
  const mainSnap = {
    supported: true,
    sameOriginChild: false,
    count: 2,
    maxLongTaskMs: 620.4,
    totalLongTaskMs: 850.4,
    countOver200ms: 2,
    countOver500ms: 1,
    lastEntryId: 2,
    byPhase: {
      boot: { count: 2, maxLongTaskMs: 620.4, totalLongTaskMs: 850.4, countOver200ms: 2, countOver500ms: 1 },
      playing: { count: 0, maxLongTaskMs: 0, totalLongTaskMs: 0, countOver200ms: 0, countOver500ms: 0 },
    },
    samples: [{ id: 1, duration: 620.4, startTime: 1000, absStartMs: 1001000, phase: 'boot', frame: 'main' }],
    recentEntries: [
      { id: 1, duration: 620.4, startTime: 1000, absStartMs: 1001000, phase: 'boot', frame: 'main' },
      { id: 2, duration: 230.0, startTime: 2000, absStartMs: 1002000, phase: 'boot', frame: 'main' },
    ],
  };
  const sameOriginDup = {
    ...mainSnap,
    sameOriginChild: true,
  };
  const crossOriginSnap = {
    supported: true,
    sameOriginChild: false,
    count: 2,
    maxLongTaskMs: 620.4,
    totalLongTaskMs: 740.4,
    countOver200ms: 1,
    countOver500ms: 1,
    lastEntryId: 2,
    byPhase: {
      boot: { count: 1, maxLongTaskMs: 620.4, totalLongTaskMs: 620.4, countOver200ms: 1, countOver500ms: 1 },
      playing: { count: 1, maxLongTaskMs: 120.0, totalLongTaskMs: 120.0, countOver200ms: 0, countOver500ms: 0 },
    },
    samples: [{ id: 2, duration: 120.0, startTime: 5000, absStartMs: 1005000, phase: 'playing', frame: 'cross_origin_iframe' }],
    recentEntries: [
      // Duplicate of entry 1 (same absStartMs & duration ±5ms) -> must be deduplicated!
      { id: 1, duration: 620.4, startTime: 1000, absStartMs: 1001001, phase: 'boot', frame: 'cross_origin_iframe' },
      { id: 2, duration: 120.0, startTime: 5000, absStartMs: 1005000, phase: 'playing', frame: 'cross_origin_iframe' },
    ],
  };

  const res = aggregateLongTaskSnapshots([mainSnap, sameOriginDup, crossOriginSnap]);
  assert.equal(res.supported, true);
  assert.equal(res.count, 3); // 2 boot + 1 playing (sameOriginDup ignored, duplicate entry deduplicated!)
  assert.equal(res.maxLongTaskMs, 620.4);
  assert.equal(res.totalLongTaskMs, 970.4);
  assert.equal(res.countOver200ms, 2);
  assert.equal(res.countOver500ms, 1);
  assert.equal(res.byPhase.boot.count, 2);
  assert.equal(res.byPhase.playing.count, 1);
  assert.equal(res.starvationWarning, true);

  // Delta with 0 new tasks must report maxLongTaskMs === 0 (NOT boot's 620.4ms!)
  const before = aggregateLongTaskSnapshots([mainSnap]);
  const noNewDelta = computeLongTaskDelta(before, before);
  assert.equal(noNewDelta.addedCount, 0);
  assert.equal(noNewDelta.addedTotalMs, 0);
  assert.equal(noNewDelta.maxLongTaskMs, 0);
  assert.equal(noNewDelta.sessionMaxLongTaskMs, 620.4);

  // Delta with 1 new 95ms task must report maxLongTaskMs === 95 (NOT boot's 620.4ms!)
  const afterOneNew = aggregateLongTaskSnapshots([{
    ...mainSnap,
    count: 3,
    totalLongTaskMs: 945.4,
    lastEntryId: 3,
    recentEntries: [
      ...mainSnap.recentEntries,
      { id: 3, duration: 95.0, startTime: 8000, absStartMs: 1008000, phase: 'playing', frame: 'main' },
    ],
  }]);
  const oneNewDelta = computeLongTaskDelta(before, afterOneNew);
  assert.equal(oneNewDelta.addedCount, 1);
  assert.equal(oneNewDelta.addedTotalMs, 95);
  assert.equal(oneNewDelta.maxLongTaskMs, 95);
  assert.equal(oneNewDelta.sessionMaxLongTaskMs, 620.4);
});

test('aggregateAudioSnapshots aggregates pastDueStarts, suspendedCount, decodeErrors', () => {
  const agg = aggregateAudioSnapshots([
    { supported: true, contextCount: 1, contextState: 'suspended', totalStarts: 10, pastDueStarts: 0, maxPastDueMs: 0, suspendedCount: 1, decodeErrors: 0 },
    { supported: true, contextCount: 1, contextState: 'running', totalStarts: 30, pastDueStarts: 3, maxPastDueMs: 42.7, suspendedCount: 0, decodeErrors: 1 },
  ]);
  assert.equal(agg.contextCount, 2);
  assert.equal(agg.contextState, 'running');
  assert.equal(agg.totalStarts, 40);
  assert.equal(agg.pastDueStarts, 3);
  assert.equal(agg.maxPastDueMs, 42.7);
  assert.equal(agg.suspendedCount, 1);
  assert.equal(agg.decodeErrors, 1);
  assert.equal(agg.audioWarning, true);
});

test('summarizeLatencies and evaluateStressClickSamples detect anomalies accurately', () => {
  const lat = summarizeLatencies([10, 50, 20, 40, 30]);
  assert.equal(lat.medianMs, 30);
  assert.equal(lat.maxMs, 50);

  const stuckBlack = evaluateStressClickSamples([
    { overallLumaMean: 0.4, upperLumaMean: 0.45, lowerLumaMean: 0.3, pixelHash: 'aaaa' },
    { overallLumaMean: 0.08, upperLumaMean: 0.005, lowerLumaMean: 0.25, pixelHash: 'bbbb' },
    { overallLumaMean: 0.08, upperLumaMean: 0.004, lowerLumaMean: 0.24, pixelHash: 'bbbc' },
  ]);
  assert.equal(stuckBlack.blackSceneStuckTextbox, true);
  assert.equal(stuckBlack.frozenUnresponsive, false);

  const frozen = evaluateStressClickSamples([
    { overallLumaMean: 0.5, upperLumaMean: 0.5, lowerLumaMean: 0.5, pixelHash: '1111' },
    { overallLumaMean: 0.5, upperLumaMean: 0.5, lowerLumaMean: 0.5, pixelHash: '1111' },
    { overallLumaMean: 0.5, upperLumaMean: 0.5, lowerLumaMean: 0.5, pixelHash: '1111' },
  ]);
  assert.equal(frozen.frozenUnresponsive, true);
  assert.equal(frozen.blackSceneStuckTextbox, false);
});

// ---------------------------------------------------------------------------
// 3. Probe D: Visual Invariant Audit heuristics
// ---------------------------------------------------------------------------

test('computeVisualAuditFromRgba detects all-black, all-white, low-variance, and textured normal frames', () => {
  const W = 160;
  const H = 90;

  const black = computeVisualAuditFromRgba(makeRgba(W, H, () => [0, 0, 0]), W, H);
  assert.equal(black.isAllBlack, true);
  assert.ok(black.warnings.some((w) => w.code === 'all_black_frame'));

  const white = computeVisualAuditFromRgba(makeRgba(W, H, () => [255, 255, 255]), W, H);
  assert.equal(white.isAllWhite, true);
  assert.ok(white.warnings.some((w) => w.code === 'all_white_frame'));

  const flatGray = computeVisualAuditFromRgba(makeRgba(W, H, () => [120, 120, 120]), W, H);
  assert.equal(flatGray.isLowVariance, true);
  assert.ok(flatGray.warnings.some((w) => w.code === 'low_variance_frame'));

  // Textured normal scene with varied colors and smooth edges -> zero false-positive warnings
  const normal = computeVisualAuditFromRgba(makeRgba(W, H, (x, y) => {
    const r = Math.floor(60 + 120 * Math.sin(x * 0.08) * 0.5 + 60);
    const g = Math.floor(80 + 100 * Math.cos(y * 0.09) * 0.5 + 50);
    const b = Math.floor(90 + 80 * ((x + y) / (W + H)));
    return [r, g, b];
  }), W, H);
  assert.equal(normal.isAllBlack, false);
  assert.equal(normal.isAllWhite, false);
  assert.equal(normal.isLowVariance, false);
  assert.equal(normal.blackSceneLitBottom, false);
  assert.equal(normal.uniformBoxCandidates.length, 0);
  assert.equal(normal.edgeClipHints.length, 0);
  assert.equal(normal.warnings.length, 0);
});

test('computeVisualAuditFromRgba detects blackSceneLitBottom', () => {
  const W = 160;
  const H = 90;
  const rgba = makeRgba(W, H, (x, y) => {
    if (y < Math.floor(H * 0.70)) return [1, 1, 1];
    // Lit dialogue box with text-like variation
    const stripe = (x % 7 < 2 && y % 5 < 2) ? 240 : 75;
    return [stripe, stripe, stripe];
  });
  const res = computeVisualAuditFromRgba(rgba, W, H);
  assert.equal(res.blackSceneLitBottom, true);
  assert.ok(res.warnings.some((w) => w.code === 'black_scene_lit_bottom'));
});

test('computeVisualAuditFromRgba detects repeated empty choice boxes but ignores boxes with text strokes', () => {
  const W = 200;
  const H = 120;

  const drawBoxes = (withText) => makeRgba(W, H, (x, y) => {
    // Rich dark-blue gradient scene background
    let r = 20 + Math.floor((x / W) * 40);
    let g = 30 + Math.floor((y / H) * 50);
    let b = 70 + Math.floor(((x + y) / (W + H)) * 60);

    const boxes = [
      { x0: 40, x1: 160, y0: 25, y1: 37 },
      { x0: 40, x1: 160, y0: 48, y1: 60 },
      { x0: 40, x1: 160, y0: 71, y1: 83 },
    ];
    for (const bx of boxes) {
      if (x >= bx.x0 && x < bx.x1 && y >= bx.y0 && y < bx.y1) {
        r = 230; g = 230; b = 235;
        if (withText && x >= bx.x0 + 14 && x < bx.x1 - 14 && y >= bx.y0 + 3 && y < bx.y1 - 3 && (x % 3 === 0)) {
          r = 20; g = 20; b = 25; // Simulated high-contrast text strokes
        }
      }
    }
    return [r, g, b];
  });

  const emptyAudit = computeVisualAuditFromRgba(drawBoxes(false), W, H);
  assert.ok(emptyAudit.uniformBoxCandidates.length >= 2, `Expected >=2 empty boxes, got ${emptyAudit.uniformBoxCandidates.length}`);
  assert.ok(emptyAudit.warnings.some((w) => w.code === 'empty_choice_box_candidate'));

  const textAudit = computeVisualAuditFromRgba(drawBoxes(true), W, H);
  assert.equal(textAudit.uniformBoxCandidates.length, 0);
  assert.ok(!textAudit.warnings.some((w) => w.code === 'empty_choice_box_candidate'));
});

test('computeVisualAuditFromRgba detects crisp text edge clipping on native 0px rows and avoids 4x downscale false positives', () => {
  const W = 200;
  const H = 100;
  const rgbaWithBottomStrokes = makeRgba(W, H, (x, y) => {
    let r = 30; let g = 40; let b = 55;
    if (y > 20 && y < 80) { r = 45 + (x % 30); g = 60; b = 80; }
    // Clipped white text strokes touching exact bottom row H-1 and H-2
    if (y >= H - 2 && x >= 30 && x <= 150 && (x % 4 < 2)) {
      return [250, 250, 250];
    }
    return [r, g, b];
  });
  const res = computeVisualAuditFromRgba(rgbaWithBottomStrokes, W, H);
  assert.ok(res.edgeClipHints.some((h) => h.edge === 'bottom'));
  assert.ok(res.warnings.some((w) => w.code === 'edge_clip_bottom'));

  // Simulate 1280x720 game with normal HUD bar at y=712..715 (downscaled buffer has noise on row H-2,
  // but native 2px edge strips at y=0..1 and y=718..719 are clean!) -> MUST produce 0 edgeClipHints!
  const cleanTop = makeRgba(1280, 2, () => [20, 30, 45]);
  const cleanBottom = makeRgba(1280, 2, () => [25, 25, 30]);
  const noFalsePos = computeVisualAuditFromRgba(rgbaWithBottomStrokes, W, H, {
    nativeHeight: 720,
    nativeEdgeStrips: { width: 1280, stripHeight: 2, topRgba: cleanTop, bottomRgba: cleanBottom },
    skipDownscaledEdgeClip: true,
  });
  assert.equal(noFalsePos.edgeClipHints.length, 0);
  assert.ok(!noFalsePos.warnings.some((w) => w.code.startsWith('edge_clip_')));

  // Now place real clipped text strokes directly on native row 719 & 718 -> MUST detect!
  const clippedBottom = makeRgba(1280, 2, (x) => (x >= 200 && x <= 700 && (x % 8 < 3) ? [250, 250, 250] : [20, 20, 25]));
  const realClip = computeVisualAuditFromRgba(rgbaWithBottomStrokes, W, H, {
    nativeHeight: 720,
    nativeEdgeStrips: { width: 1280, stripHeight: 2, topRgba: cleanTop, bottomRgba: clippedBottom },
    skipDownscaledEdgeClip: true,
  });
  assert.equal(realClip.edgeClipHints.length, 1);
  assert.equal(realClip.edgeClipHints[0].edge, 'bottom');
  assert.equal(realClip.edgeClipHints[0].row, 719);
  assert.equal(realClip.edgeClipHints[0].nativeResolutionChecked, true);
});

// ---------------------------------------------------------------------------
// 4. Probe E: ZIP32 / ZIP64 CD Parser, Feature Coverage Matrix, Core Scanner
// ---------------------------------------------------------------------------

test('readZipCentralDirectory parses ZIP32, ZIP64, and Shift-JIS filenames without extraction', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'retrom-probe-zip-'));
  try {
    // Shift-JIS bytes for "テスト.txt" = 0x83 0x65 0x83 0x58 0x83 0x67 .txt
    const sjisName = Buffer.concat([Buffer.from([0x83, 0x65, 0x83, 0x58, 0x83, 0x67]), Buffer.from('.txt', 'ascii')]);
    const zip32Path = path.join(tmpDir, 'game_zip32.zip');
    await fsp.writeFile(zip32Path, buildSyntheticZip([
      { name: 'Game.exe', data: 'MZ' },
      { name: 'Game_cn.exe', data: 'MZ' },
      { name: '.retrom/launches/cn.json', data: '{}' },
      { name: 'uif_config.json', data: '{}' },
      { name: 'sjis_ext.bin', data: 'xx' },
      { name: 'movie/op.mpg', data: 'vid' },
      { name: 'movie/op_m.mpg', data: 'mask' },
      { name: 'fx/spark.efk', data: 'efk' },
      { name: 'emote/hero.psb', data: 'psb' },
      { name: 'fonts/NotoSans.ttf', data: 'ttf' },
      { nameBytes: sjisName, data: 'sjis', flags: 0 },
    ]));

    const cd32 = await readZipCentralDirectory(zip32Path);
    assert.equal(cd32.isZip64, false);
    assert.equal(cd32.entries.length, 11);
    assert.ok(cd32.entries.some((e) => e.path === 'テスト.txt'));

    const zip64Path = path.join(tmpDir, 'game_zip64.zip');
    await fsp.writeFile(zip64Path, buildSyntheticZip([
      { name: 'game/archive.rpa', data: 'RPA' },
      { name: 'game/secret.dll', data: 'DLL', declaredSize: 12 * 1024 * 1024 },
      { name: 'extra/model.blend', data: 'BLD' },
      { name: 'root.pfs', data: 'PFS' },
      { name: 'data.ypf', data: 'YPF' },
      { name: 'data.arc', data: 'ARC' },
      { name: 'scene.int', data: 'INT' },
      { name: 'script.war', data: 'WAR' },
    ], { forceZip64: true }));

    const cd64 = await readZipCentralDirectory(zip64Path);
    assert.equal(cd64.isZip64, true);
    assert.equal(cd64.entries.length, 8);
    const secretDll = cd64.entries.find((e) => e.path === 'game/secret.dll');
    assert.equal(secretDll.uncompressedSize, 12 * 1024 * 1024);

    // Mock core repo with scripts/static-scan.mjs supporting --hg3-limit --emote-limit --quiet --output
    const mockRepo = path.join(tmpDir, 'mock-core-repo');
    await fsp.mkdir(path.join(mockRepo, 'scripts'), { recursive: true });
    await fsp.writeFile(
      path.join(mockRepo, 'scripts', 'static-scan.mjs'),
      `import fs from 'node:fs';
      const args = process.argv.slice(2);
      const outIdx = args.indexOf('--output');
      const hasFastFlags = args.includes('--hg3-limit') && args.includes('--emote-limit') && args.includes('--quiet');
      const payload = {
        total: 2, passed: 1, failed: 1,
        blockerSummary: { missing_op: ['game_zip32.zip'] },
        warningSummary: hasFastFlags ? { sjis_ext_used: ['game_zip32.zip'] } : {},
        games: [{ label: 'game_zip32.zip', blockers: [{ code: 'missing_op' }], warnings: [{ code: 'sjis_ext_used' }] }]
      };
      if (outIdx >= 0 && args[outIdx + 1]) {
        fs.writeFileSync(args[outIdx + 1], JSON.stringify(payload));
      } else {
        console.log(JSON.stringify(payload));
      }\n`,
    );

    const report = await scanPreflight({ dir: tmpDir, core: 'catsystem2', coreRepo: mockRepo });
    assert.equal(report.totalTargets, 2);
    assert.equal(report.parsedOk, 2);
    assert.equal(report.featureCoverageMatrix.retrom_launches.count, 1);
    assert.equal(report.featureCoverageMatrix.uif_config.count, 1);
    assert.equal(report.featureCoverageMatrix.sjis_ext.count, 1);
    assert.equal(report.featureCoverageMatrix.multi_exe.count, 1);
    assert.equal(report.featureCoverageMatrix.video_alpha_mask.count, 1);
    assert.equal(report.featureCoverageMatrix.efk_effects.count, 1);
    assert.equal(report.featureCoverageMatrix.psb_emote.count, 1);
    assert.equal(report.featureCoverageMatrix.bundled_fonts.count, 1);
    assert.equal(report.featureCoverageMatrix.rpa_archive.count, 1);
    assert.equal(report.featureCoverageMatrix.disguised_dll_or_blend.count, 1);
    assert.equal(report.featureCoverageMatrix.pfs_archive.count, 1);
    assert.equal(report.featureCoverageMatrix.ypf_archive.count, 1);
    assert.equal(report.featureCoverageMatrix.arc_archive.count, 1);
    assert.equal(report.featureCoverageMatrix.int_archive.count, 1);
    assert.equal(report.featureCoverageMatrix.war_archive.count, 1);

    // xp3_archive was absent in both zips -> must appear in zeroCoverageBlindSpots
    assert.ok(report.zeroCoverageBlindSpots.includes('xp3_archive'));
    // Core static scanner ran with fast flags + --output file and merged into matching game
    assert.equal(report.coreStaticScan.invoked, true);
    assert.equal(report.coreStaticScan.ok, true);
    assert.ok(report.coreStaticScan.args.includes('--hg3-limit'));
    assert.ok(report.coreStaticScan.args.includes('--output'));
    assert.ok(report.coreStaticScan.warningSummary.sjis_ext_used);
    const g32 = report.games.find((g) => g.filename === 'game_zip32.zip');
    assert.equal(g32.scannerWarnings.length, 1);
    assert.equal(g32.scannerBlockers.length, 1);

    // Compact summary omits bulky per-game array when --out is used
    const compact = buildCompactPreflightSummary(report, '/tmp/out.json');
    assert.equal(compact.outFile, '/tmp/out.json');
    assert.equal(compact.games, undefined);
    assert.ok(compact.coveredFeatures.int_archive.count === 1);

    // CLI --out writes full report to disk and prints compact summary to stdout
    const outPath = path.join(tmpDir, 'report.json');
    const cliRes = await execFileAsync(process.execPath, [
      path.join(__dirname, 'preflight_scan.mjs'),
      '--dir', tmpDir, '--core', 'catsystem2', '--out', outPath,
    ]);
    const stdoutParsed = JSON.parse(cliRes.stdout);
    const fileParsed = JSON.parse(await fsp.readFile(outPath, 'utf8'));
    assert.equal(stdoutParsed.games, undefined);
    assert.equal(stdoutParsed.outFile, outPath);
    assert.equal(fileParsed.games.length, 2);

    // Timeout reporting on slow core static scanner
    const slowRepo = path.join(tmpDir, 'slow-core-repo');
    await fsp.mkdir(path.join(slowRepo, 'scripts'), { recursive: true });
    await fsp.writeFile(
      path.join(slowRepo, 'scripts', 'static-scan.mjs'),
      `setTimeout(() => console.log('{}'), 5000);\n`,
    );
    const timedOutReport = await scanPreflight({ dir: tmpDir, coreRepo: slowRepo, scannerTimeoutMs: 150 });
    assert.equal(timedOutReport.coreStaticScan.invoked, true);
    assert.equal(timedOutReport.coreStaticScan.ok, false);
    assert.equal(timedOutReport.coreStaticScan.timedOut, true);
    assert.ok(timedOutReport.coreStaticScan.error.includes('timed out'));
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('classifyGameEntries excludes standard runtime DLLs from disguised_dll_or_blend while keeping game/ DLLs', () => {
  assert.equal(isStandardRuntimeDll('lib/py3-windows-x86_64/librenpython.dll', 'librenpython.dll'), true);
  assert.equal(isStandardRuntimeDll('lib/py3-windows-x86_64/libglesv2.dll', 'libglesv2.dll'), true);
  assert.equal(isStandardRuntimeDll('lib/py3-windows-x86_64/libpython3.12.dll', 'libpython3.12.dll'), true);
  assert.equal(isStandardRuntimeDll('game/secret.dll', 'secret.dll'), false);
  assert.equal(isStandardRuntimeDll('custom_archive.dll', 'custom_archive.dll'), false);

  const renpyClean = classifyGameEntries([
    { path: 'lib/py3-windows-x86_64/librenpython.dll', isDirectory: false, uncompressedSize: 25 * 1024 * 1024 },
    { path: 'lib/py3-windows-x86_64/libpython3.12.dll', isDirectory: false, uncompressedSize: 13 * 1024 * 1024 },
    { path: 'lib/py3-windows-x86_64/libGLESv2.dll', isDirectory: false, uncompressedSize: 7 * 1024 * 1024 },
    { path: 'game/archive.rpa', isDirectory: false, uncompressedSize: 100 * 1024 * 1024 },
  ]);
  assert.equal(renpyClean.features.disguised_dll_or_blend, false);
  assert.equal(renpyClean.disguisedArchives.length, 0);

  const renpyDisguised = classifyGameEntries([
    { path: 'lib/py3-windows-x86_64/librenpython.dll', isDirectory: false, uncompressedSize: 25 * 1024 * 1024 },
    { path: 'game/payload.dll', isDirectory: false, uncompressedSize: 2 * 1024 * 1024 },
  ]);
  assert.equal(renpyDisguised.features.disguised_dll_or_blend, true);
  assert.equal(renpyDisguised.disguisedArchives.length, 1);
  assert.equal(renpyDisguised.disguisedArchives[0].path, 'game/payload.dll');
});

test('scanPreflight supports single-ZIP --dir with directory-only python --json array scanner', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'retrom-probe-singlepy-'));
  try {
    const singleZip = path.join(tmpDir, 'sample_renpy.zip');
    await fsp.writeFile(singleZip, buildSyntheticZip([
      { name: 'game/archive.rpa', data: 'RPA' },
      { name: 'lib/py3-windows-x86_64/librenpython.dll', data: 'DLL', declaredSize: 25 * 1024 * 1024 },
    ], { forceZip64: true }));

    const pyRepo = path.join(tmpDir, 'mock-renpy-repo');
    await fsp.mkdir(path.join(pyRepo, 'scripts'), { recursive: true });
    // Strict directory-only python scanner matching renpy-web/scripts/scan-games.py --json contract
    await fsp.writeFile(
      path.join(pyRepo, 'scripts', 'scan-games.py'),
      `import json, os, sys
args = sys.argv[1:]
as_json = '--json' in args
target = [a for a in args if a != '--json'][0]
assert os.path.isdir(target), f'Expected directory, got {target}'
zips = [f for f in sorted(os.listdir(target)) if f.endswith('.zip')]
out = [{'file': z, 'swapped_rpa': ['archive.rpa'], 'bundled_videos': ['op.webm', 'ed.webm'], 'has_steam_appid': False} for z in zips]
print(json.dumps(out))
`,
    );

    const report = await scanPreflight({ dir: singleZip, core: 'renpy', coreRepo: pyRepo });
    assert.equal(report.totalTargets, 1);
    assert.equal(report.parsedOk, 1);
    assert.equal(report.featureCoverageMatrix.disguised_dll_or_blend.count, 0);
    assert.equal(report.coreStaticScan.invoked, true);
    assert.equal(report.coreStaticScan.ok, true);
    assert.equal(report.coreStaticScan.format, 'json_array');
    assert.deepEqual(report.coreStaticScan.warningSummary.swapped_rpa, ['sample_renpy.zip']);
    assert.deepEqual(report.coreStaticScan.warningSummary.bundled_videos, ['sample_renpy.zip']);
    assert.equal(report.games[0].scannerWarnings.length, 2);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('classifyGameEntries and buildFeatureCoverageMatrix report zero-coverage blind spots cleanly', () => {
  const indicators = classifyGameEntries([
    { path: 'game.exe', isDirectory: false, uncompressedSize: 1000 },
    { path: 'data.xp3', isDirectory: false, uncompressedSize: 50000 },
  ]);
  assert.equal(indicators.features.xp3_archive, true);
  assert.equal(indicators.features.multi_exe, false);
  const cov = buildFeatureCoverageMatrix([{ filename: 'a.zip', indicators }], { core: 'kirikiri2' });
  assert.equal(cov.matrix.xp3_archive.covered, true);
  assert.ok(cov.zeroCoverageBlindSpots.includes('uif_config'));
  assert.ok(cov.coreRelevantBlindSpots.includes('uif_config'));
  assert.ok(!cov.coreRelevantBlindSpots.includes('rpa_archive'));
});

// ---------------------------------------------------------------------------
// 5. CLI argument parsing tests (playtest_ctl.mjs & preflight_scan.mjs)
// ---------------------------------------------------------------------------

test('playtest_ctl.mjs parseArgs and payload builders handle all new and legacy flags', () => {
  const openParsed = parseCtlArgs([
    'open', '--session', '/tmp/s.json', '--game-id', 'g1',
    '--probe-toolbar', '--probe-interval', '600', '--fps-ms', '1500',
  ]);
  assert.equal(openParsed.cmd, 'open');
  const openPayload = buildOpenPayload(openParsed.flags);
  assert.equal(openPayload.gameId, 'g1');
  assert.equal(openPayload.probeToolbar, true);
  assert.equal(openPayload.probeIntervalMs, 600);
  assert.equal(openPayload.measureFpsMs, 1500);

  const stressParsed = parseCtlArgs([
    'stress-click', '--count', '30', '--interval', '120',
    '--x', '0.4', '--y', '0.6', '--menu-toggle', '--settle-ms', '750', '--shot-prefix', 'burst1',
  ]);
  assert.equal(stressParsed.cmd, 'stress-click');
  const stressPayload = buildStressClickPayload(stressParsed.flags);
  assert.deepEqual(stressPayload, {
    count: 30,
    intervalMs: 120,
    x: 0.4,
    y: 0.6,
    px: false,
    menuToggle: true,
    settleMs: 750,
    shotPrefix: 'burst1',
  });

  const auditParsed = parseCtlArgs(['visual-audit', '--max-width', '240', '--shot-name', 'chk1']);
  assert.equal(auditParsed.cmd, 'visual-audit');
  assert.deepEqual(buildVisualAuditPayload(auditParsed.flags), {
    maxWidth: 240,
    saveShotName: 'chk1',
  });

  const preflightParsed = parsePreflightArgs(['--dir', '/data/zips', '--core', 'renpy', '--out', '/tmp/out.json']);
  assert.equal(preflightParsed.flags.dir, '/data/zips');
  assert.equal(preflightParsed.flags.core, 'renpy');
  assert.equal(preflightParsed.flags.out, '/tmp/out.json');
});

test('playtest_ctl.mjs, preflight_scan.mjs, and batch_sweep.mjs --help exit cleanly with 0', async () => {
  const ctlHelp = await execFileAsync(process.execPath, [path.join(__dirname, 'playtest_ctl.mjs'), '--help']);
  assert.ok(ctlHelp.stdout.includes('boot-probe'));
  assert.ok(ctlHelp.stdout.includes('stress-click'));
  assert.ok(ctlHelp.stdout.includes('visual-audit'));
  assert.ok(ctlHelp.stdout.includes('contact-sheet'));
  assert.ok(ctlHelp.stdout.includes('run-recipe'));
  assert.ok(ctlHelp.stdout.includes('--compact'));
  assert.ok(ctlHelp.stdout.includes('--full'));

  const preHelp = await execFileAsync(process.execPath, [path.join(__dirname, 'preflight_scan.mjs'), '--help']);
  assert.ok(preHelp.stdout.includes('--core-repo'));
  assert.ok(preHelp.stdout.includes('Feature Coverage Matrix'));

  const sweepHelp = await execFileAsync(process.execPath, [path.join(__dirname, 'batch_sweep.mjs'), '--help']);
  assert.ok(sweepHelp.stdout.includes('--manifest'));
  assert.ok(sweepHelp.stdout.includes('--game-ids'));
  assert.ok(sweepHelp.stdout.includes('--raw-dir'));
});

// ---------------------------------------------------------------------------
// 6. Cost-optimization helpers: contact-sheet, run-recipe, compact output, batch_sweep triage
// ---------------------------------------------------------------------------

test('parseShotSpecs and buildContactSheetPayload parse labeled and unlabeled shot lists', () => {
  const specs = parseShotSpecs('01_boot:/tmp/a.webp, /tmp/02_play.webp, 03_stress:/tmp/c.png');
  assert.equal(specs.length, 3);
  assert.deepEqual(specs[0], { label: '01_boot', path: '/tmp/a.webp' });
  assert.deepEqual(specs[1], { label: '02_play', path: '/tmp/02_play.webp' });
  assert.deepEqual(specs[2], { label: '03_stress', path: '/tmp/c.png' });

  const parsed = parseCtlArgs([
    'contact-sheet', '--shots', '01_boot:/tmp/a.webp,02_play:/tmp/b.webp',
    '--out', '/tmp/sheet.webp', '--quality', '0.85',
  ]);
  const payload = buildContactSheetPayload(parsed.flags);
  assert.equal(payload.shots.length, 2);
  assert.equal(payload.outPath, path.resolve('/tmp/sheet.webp'));
  assert.equal(payload.quality, 0.85);
});

test('buildRecipePayload supports inline JSON, recipe file, and CLI flag overrides', async () => {
  const inline = parseCtlArgs([
    'run-recipe', '--game-id', 'g9', '--out-dir', '/tmp/r9', '--close-after',
    '--recipe', '{"steps":[{"op":"wait","ms":100}],"stressClick":{"count":10}}',
  ]);
  const p1 = buildRecipePayload(inline.flags);
  assert.equal(p1.gameId, 'g9');
  assert.equal(p1.outDir, '/tmp/r9');
  assert.equal(p1.closeAfter, true);
  assert.equal(p1.steps.length, 1);
  assert.equal(p1.stressClick.count, 10);

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'retrom-recipe-test-'));
  try {
    const recipeFile = path.join(tmpDir, 'recipe.json');
    await fsp.writeFile(recipeFile, JSON.stringify({
      gameId: 'g-file',
      probeToolbar: true,
      steps: [{ op: 'click', x: 0.5, y: 0.5 }],
    }));
    const fromFile = parseCtlArgs(['run-recipe', '--recipe', recipeFile, '--settle', '1500']);
    const p2 = buildRecipePayload(fromFile.flags);
    assert.equal(p2.gameId, 'g-file');
    assert.equal(p2.probeToolbar, true);
    assert.equal(p2.settleMs, 1500);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('classifyTriageResult accurately categorizes CLEAN, WARN_NEEDS_REVIEW, and FAIL', () => {
  const clean = classifyTriageResult({
    open: { ok: true, bootStatus: 'running', bootMs: 3200, fps: { avg_fps: 59.5 }, bootProbe: { maxLongTaskMs: 120, starvationWarning: false } },
    stress: { ok: true, fps: { avg: 58.1, min: 52.0 }, blackSceneStuckTextbox: false, frozenUnresponsive: false },
    visualAudit: { ok: true, isAllBlack: false, isAllWhite: false, blackSceneLitBottom: false, warnings: [] },
    audioHealth: { contextState: 'running', pastDueStarts: 0, decodeErrors: 0, audioWarning: false },
    telemetry: { consoleErrorCount: 0, pageErrorCount: 0, gpuValidationWarningCount: 0, httpErrorCount: 0 },
  });
  assert.equal(clean.verdict, 'CLEAN');
  assert.equal(clean.reasons.length, 0);

  const warn = classifyTriageResult({
    open: { ok: true, bootStatus: 'running', bootMs: 8200, bootProbe: { maxLongTaskMs: 740, starvationWarning: true } },
    stress: { ok: true, fps: { avg: 14.5, min: 9.0 }, blackSceneStuckTextbox: false, frozenUnresponsive: false },
    visualAudit: { ok: true, warnings: [{ code: 'empty_choice_box_candidate' }] },
    audioHealth: { contextState: 'running', pastDueStarts: 2, decodeErrors: 0, audioWarning: true },
    telemetry: { consoleErrorCount: 1, pageErrorCount: 0, gpuValidationWarningCount: 0, httpErrorCount: 0 },
  });
  assert.equal(warn.verdict, 'WARN_NEEDS_REVIEW');
  assert.ok(warn.reasons.some((r) => r.startsWith('boot_starvation')));
  assert.ok(warn.reasons.some((r) => r.startsWith('audio_warning')));
  assert.ok(warn.reasons.includes('visual:empty_choice_box_candidate'));
  assert.ok(warn.reasons.some((r) => r.startsWith('low_stress_fps')));

  const fail = classifyTriageResult({
    open: { ok: false, bootStatus: 'timeout', bootError: 'Timed out' },
    telemetry: { pageErrorCount: 1 },
  });
  assert.equal(fail.verdict, 'FAIL');
  assert.ok(fail.reasons.some((r) => r.startsWith('boot_timeout')));
  assert.ok(fail.reasons.includes('page_errors:1'));

  // Modal-blocked dark screen (e.g. centered 18+ age gate on black canvas, lumaMean=0.011) must NEVER be CLEAN
  const darkModal = classifyTriageResult({
    open: { ok: true, bootStatus: 'running', bootMs: 3500, fps: { avg_fps: 60 }, bootProbe: { maxLongTaskMs: 289, starvationWarning: false } },
    advance: { tries: 6, unchangedFromBoot: true, unchangedOnDarkScreen: true, finalLumaMean: 0.011 },
    stress: { ok: true, fps: { avg: 60, min: 60 }, canvasFrameDelta: { uniqueHashes: 1 }, blackSceneStuckTextbox: false, frozenUnresponsive: false },
    visualAudit: { ok: true, lumaMean: 0.011, lumaStd: 0.0586, isAllBlack: false, isAllWhite: false, blackSceneLitBottom: false, warnings: [] },
    audioHealth: { contextState: 'running', pastDueStarts: 0, decodeErrors: 0, audioWarning: false },
    telemetry: { consoleErrorCount: 0, pageErrorCount: 0, gpuValidationWarningCount: 0, httpErrorCount: 0 },
  });
  assert.equal(darkModal.verdict, 'WARN_NEEDS_REVIEW');
  assert.ok(darkModal.reasons.some((r) => r.startsWith('visual:dark_or_modal_blocked')));
  assert.ok(darkModal.reasons.includes('advance:unchanged_on_dark_or_modal_screen'));
});

test('health, logs, and state compact summaries report identical currentGameId and warning counts', () => {
  const sharedDiag = { consoleErrorCount: 0, consoleWarningCount: 2, pageErrorCount: 0, gpuValidationWarningCount: 1 };
  const healthRaw = {
    ok: true,
    currentGameId: 'game-42',
    gpu: { gpuMode: 'swiftshader', isSwiftShader: true },
    longTasks: { maxLongTaskMs: 210, starvationWarning: false },
    audioHealth: { contextState: 'running', totalStarts: 4, pastDueStarts: 0, audioWarning: false },
    ...sharedDiag,
    telemetry: sharedDiag,
  };
  const logsRaw = {
    ok: true,
    currentGameId: 'game-42',
    gpu: { gpuMode: 'swiftshader', isSwiftShader: true },
    longTasks: { maxLongTaskMs: 210, starvationWarning: false },
    audioHealth: { contextState: 'running', totalStarts: 4, pastDueStarts: 0, audioWarning: false },
    ...sharedDiag,
    telemetry: sharedDiag,
  };
  const h = summarizeCliOutput('health', healthRaw);
  const l = summarizeCliOutput('logs', logsRaw);
  assert.equal(h.currentGameId, 'game-42');
  assert.equal(l.currentGameId, 'game-42');
  assert.equal(h.consoleWarnings, 2);
  assert.equal(l.consoleWarnings, 2);
  assert.equal(h.gpuWarnings, 1);
  assert.equal(l.gpuWarnings, 1);
});

test('buildActPayload forwards --out-dir and omits it when absent', () => {
  const withOut = parseCtlArgs(['act', '--out-dir', '/tmp/custom_shots', '--steps', '[{"op":"shot","name":"s1"}]']);
  const p1 = buildActPayload(withOut.flags);
  assert.equal(p1.outDir, path.resolve('/tmp/custom_shots'));
  assert.equal(p1.steps.length, 1);

  const withoutOut = parseCtlArgs(['act', '--steps', '[{"op":"wait","ms":100}]']);
  const p2 = buildActPayload(withoutOut.flags);
  assert.equal(p2.outDir, undefined);
  assert.equal(p2.steps.length, 1);
});

test('summarizeCliOutput keeps stdout compact (<= 25 lines) and preserves key verdicts & paths', () => {
  const verboseOpen = {
    ok: true,
    bootStatus: 'running',
    bootMs: 4100,
    purpose: 'play',
    coreId: 'catsystem2_web',
    gpu: { gpuMode: 'egl', isSwiftShader: false },
    fps: { avg_fps: 60.0 },
    bootProbe: { maxLongTaskMs: 110, toolbarClicksOkTotal: '2/2', toolbarMedianMs: 45, starvationWarning: false, toolbarSamples: Array(20).fill({}) },
    longTasks: { maxLongTaskMs: 110, recentEntries: Array(150).fill({ id: 1, duration: 55 }) },
    audioHealth: { contextState: 'running', pastDueStarts: 0 },
    screenshot: { preferred_path: '/tmp/01_boot.webp' },
    telemetry: { consoleErrorCount: 0, pageErrorCount: 0, gpuValidationWarningCount: 0, engineHighlights: Array(60).fill({}) },
  };
  const compactOpen = summarizeCliOutput('open', verboseOpen, { detailPath: '/tmp/01_boot.json' });
  const lines = JSON.stringify(compactOpen, null, 2).split('\n');
  assert.ok(lines.length <= 26, `Expected <= 26 lines, got ${lines.length}`);
  assert.equal(compactOpen.preferred_path, '/tmp/01_boot.webp');
  assert.equal(compactOpen.detail_json, '/tmp/01_boot.json');
  assert.equal(compactOpen.longTasks, undefined);

  // Verify reload-save, restore-preview, sync-save, and oneshot also honor --compact cleanly
  for (const subcmd of ['reload-save', 'restore-preview', 'boot-probe']) {
    const compacted = summarizeCliOutput(subcmd, { ...verboseOpen, saveId: 'save-123' }, { detailPath: `/tmp/${subcmd}.json` });
    const subLines = JSON.stringify(compacted, null, 2).split('\n');
    assert.ok(subLines.length <= 26, `${subcmd}: expected <= 26 lines, got ${subLines.length}`);
    assert.equal(compacted.saveId, 'save-123');
    assert.equal(compacted.longTasks, undefined);
    assert.equal(compacted.telemetry, undefined);
  }

  const compactSync = summarizeCliOutput('sync-save', {
    ok: true,
    alreadyAutoSynced: true,
    mode: 'server_save',
    saveApiEvent: { status: 200 },
    runtime: { restorePreviewAvailable: false, moduleInfo: { resourceOverlaySample: Array(50).fill('x') } },
  });
  assert.equal(compactSync.alreadyAutoSynced, true);
  assert.equal(compactSync.saveApiStatus, 200);
  assert.equal(compactSync.runtime, undefined);

  const compactOneshot = summarizeCliOutput('oneshot', {
    init: { gpu_mode: 'egl', isSwiftShader: false },
    info: { game: { title: 'Test Game' } },
    open: verboseOpen,
    act: { ok: true, results: [{ i: 0, shot: { preferred_path: '/tmp/s1.webp' } }], telemetry: { consoleErrorCount: 0 } },
  });
  assert.equal(compactOneshot.title, 'Test Game');
  assert.equal(compactOneshot.open.longTasks, undefined);
  assert.deepEqual(compactOneshot.act.screenshots, ['/tmp/s1.webp']);

  const compactRecipe = summarizeCliOutput('run-recipe', {
    ok: true,
    gameId: 'g1',
    contact_sheet: '/tmp/contact_sheet.webp',
    triage: { verdict: 'CLEAN', reasons: [], metrics: { bootMs: 3000, stressFpsAvg: 60 } },
    screenshots: [{ label: '01_boot', path: '/tmp/01_boot.webp' }],
  }, { detailPath: '/tmp/recipe_result.json' });
  assert.equal(compactRecipe.verdict, 'CLEAN');
  assert.equal(compactRecipe.contact_sheet, '/tmp/contact_sheet.webp');
  assert.equal(compactRecipe.detail_json, '/tmp/recipe_result.json');
});

test('batch_sweep.mjs loadSweepTargets, parseArgs, and formatSummaryTable work cleanly', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'retrom-sweep-test-'));
  try {
    const manifestPath = path.join(tmpDir, 'manifest.json');
    await fsp.writeFile(manifestPath, JSON.stringify({
      games: [
        { game_id: 'g1', title: 'Game One', import_status: 'ok' },
        { game_id: 'g2', title: 'Game Two', import_status: 'failed' },
        { game_id: 'g3', title: 'Game Three', import_status: 'published' },
      ],
    }));
    const targets = loadSweepTargets({ manifestPath });
    assert.equal(targets.length, 2);
    assert.deepEqual(targets.map((t) => t.gameId), ['g1', 'g3']);

    const csvTargets = loadSweepTargets({ gameIdsCsv: 'a1, a2, a3', limit: 2 });
    assert.deepEqual(csvTargets.map((t) => t.gameId), ['a1', 'a2']);

    const flags = parseSweepArgs(['--manifest', manifestPath, '--skip-stress', '--boot-timeout', '30000']);
    assert.equal(flags['skip-stress'], true);
    assert.equal(flags['boot-timeout'], '30000');

    const table = formatSummaryTable({
      totalGames: 2,
      counts: { CLEAN: 1, WARN_NEEDS_REVIEW: 1, FAIL: 0 },
      triagePath: '/tmp/triage.json',
      games: [
        { gameId: 'g1', verdict: 'CLEAN', reasons: [], metrics: { bootMs: 3100, bootFpsAvg: 60, stressFpsAvg: 58, maxLongTaskMs: 120 } },
        { gameId: 'g3', verdict: 'WARN_NEEDS_REVIEW', reasons: ['audio_warning:pastDue=1,decodeErr=0'], metrics: { bootMs: 4200, bootFpsAvg: 55, stressFpsAvg: 48, maxLongTaskMs: 610 } },
      ],
    });
    assert.ok(table.includes('CLEAN=1 WARN=1 FAIL=0'));
    assert.ok(table.includes('WARN_NEEDS_REVIEW'));
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
