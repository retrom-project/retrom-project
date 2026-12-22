/**
 * Pure-JS probe helpers, classifiers, visual invariant analyzer, and
 * browser init-script generator for Retrom batch playability testing.
 *
 * Zero external dependencies. Safe to import in Node unit tests and
 * inject into Playwright pages/frames via addInitScript / evaluate.
 */

export const SOFTWARE_RENDERER_RE = /swiftshader|llvmpipe|softpipe|software|basic render/i;

export const GPU_VALIDATION_RULES = [
  { category: 'wgpu', re: /\bwgpu\b|\bwebgpu\b|\bwgsl\b|render pass|bind group|validation error.*(?:gpu|buffer|texture|pipeline)/i },
  { category: 'webgl', re: /\bwebgl\b\s*[:\d]|[. ]webgl\b.*(?:warning|error|invalid|context lost)/i },
  { category: 'gl_error', re: /\b(?:INVALID_OPERATION|INVALID_ENUM|INVALID_VALUE|INVALID_FRAMEBUFFER_OPERATION|OUT_OF_MEMORY|GL_[A-Z0-9_]+)\b/ },
  { category: 'shader_pipeline', re: /\b(?:shader|glsl|pipeline|uniform)\b.*(?:error|warn|invalid|fail|mismatch|unsupported|compil|link|location|bind)/i },
  { category: 'shader_pipeline', re: /(?:error|warn|invalid|fail|mismatch).*\b(?:shader|glsl|pipeline|uniform)\b/i },
];

/**
 * Classify a console warning/error string as a GPU/WebGL/WebGPU validation issue.
 * Returns { category, matched } or null if unrelated.
 */
export function classifyGpuValidationWarning(text) {
  const s = String(text || '');
  if (!s) return null;
  for (const rule of GPU_VALIDATION_RULES) {
    const m = rule.re.exec(s);
    if (m) {
      return { category: rule.category, matched: m[0] };
    }
  }
  return null;
}

/**
 * Normalize GPU / WebGL renderer identity so SwiftShader blind spots are always explicit.
 */
export function buildGpuTelemetry(sessionInfo = {}) {
  const webgl = sessionInfo.webgl || {};
  const webglVendor = sessionInfo.webglVendor ?? sessionInfo.webgl_vendor ?? webgl.vendor ?? null;
  const webglRenderer = sessionInfo.webglRenderer ?? sessionInfo.webgl_renderer ?? webgl.renderer ?? null;
  const gpuMode = sessionInfo.gpuMode ?? sessionInfo.gpu_mode ?? null;
  const rendererStr = String(webglRenderer || '');
  const isSwiftShader = Boolean(
    gpuMode === 'swiftshader' ||
    gpuMode === 'none' ||
    webgl.isSoftware === true ||
    (rendererStr && SOFTWARE_RENDERER_RE.test(rendererStr)),
  );
  const hardwareAccelerated = typeof sessionInfo.hardwareAccelerated === 'boolean'
    ? sessionInfo.hardwareAccelerated
    : (typeof sessionInfo.hardware_accelerated === 'boolean'
      ? sessionInfo.hardware_accelerated
      : !isSwiftShader);
  const requestedGpu = sessionInfo.requestedGpu ?? sessionInfo.requested_gpu ?? null;
  let fallbackReason = sessionInfo.fallbackReason ?? sessionInfo.fallback_reason ?? null;
  if (!fallbackReason && isSwiftShader && requestedGpu && requestedGpu !== 'swiftshader' && requestedGpu !== 'none') {
    const dri = sessionInfo.dri;
    if (dri && dri.available === false) {
      fallbackReason = `Host DRI unavailable (${dri.device || '/dev/dri/renderD128'}: ${dri.reason || 'inaccessible'}); fell back to swiftshader`;
    } else {
      fallbackReason = `Requested GPU mode "${requestedGpu}" resolved to software renderer (${webglRenderer || 'swiftshader'})`;
    }
  }
  return {
    gpuMode,
    requestedGpu,
    webglVendor,
    webglRenderer,
    isSwiftShader,
    hardwareAccelerated,
    fallbackReason,
  };
}

/**
 * Aggregate PerformanceObserver('longtask') snapshots collected from page + frames.
 * Deduplicates same-thread duplicate entries (matching absStartMs ±5ms and duration ±5ms)
 * and preserves monotonic entry metadata for accurate delta-window calculations.
 */
export function aggregateLongTaskSnapshots(snapshots = [], options = {}) {
  const thresholdWarnMs = Number(options.starvationMs ?? 500);
  const initPhase = () => ({
    count: 0,
    maxLongTaskMs: 0,
    totalLongTaskMs: 0,
    countOver200ms: 0,
    countOver500ms: 0,
  });

  const byPhase = {
    boot: initPhase(),
    playing: initPhase(),
  };

  let supported = false;
  let totalCount = 0;
  let maxLongTaskMs = 0;
  let totalLongTaskMs = 0;
  let countOver200ms = 0;
  let countOver500ms = 0;
  const dedupedSamples = [];
  const seenRecentEntries = [];
  let maxEntryId = 0;

  // Prefer snapshots that are not marked sameOriginChild; if all snapshots carry entries, deduplicate.
  const activeSnapshots = snapshots.filter((s) => s && typeof s === 'object' && !s.sameOriginChild);
  const sourceSnapshots = activeSnapshots.length ? activeSnapshots : snapshots.filter((s) => s && typeof s === 'object');

  const isDuplicateEntry = (entry) => {
    if (!Number.isFinite(entry.absStartMs)) return false;
    for (const prev of seenRecentEntries) {
      if (
        Math.abs(prev.absStartMs - entry.absStartMs) <= 5 &&
        Math.abs(prev.duration - entry.duration) <= 5
      ) {
        return true;
      }
    }
    return false;
  };

  for (const snap of sourceSnapshots) {
    if (snap.supported) supported = true;
    if (Number.isFinite(snap.lastEntryId)) {
      maxEntryId = Math.max(maxEntryId, Number(snap.lastEntryId));
    }

    // If snapshot carries full recentEntries AND count matches entries length (or deduplicating >1 frames),
    // compute directly from deduplicated entries so same-thread frames can never double-count.
    const hasEntries = Array.isArray(snap.recentEntries) && snap.recentEntries.length > 0;
    if (hasEntries && sourceSnapshots.length > 1) {
      for (const e of snap.recentEntries) {
        if (!e || !Number.isFinite(e.duration) || e.duration <= 0) continue;
        if (isDuplicateEntry(e)) continue;
        seenRecentEntries.push(e);
        if (Number.isFinite(e.id)) maxEntryId = Math.max(maxEntryId, Number(e.id));
        const dur = Number(e.duration);
        const ph = e.phase === 'playing' ? 'playing' : 'boot';
        totalCount += 1;
        totalLongTaskMs += dur;
        if (dur > maxLongTaskMs) maxLongTaskMs = dur;
        if (dur > 200) countOver200ms += 1;
        if (dur > 500) countOver500ms += 1;
        byPhase[ph].count += 1;
        byPhase[ph].totalLongTaskMs += dur;
        if (dur > byPhase[ph].maxLongTaskMs) byPhase[ph].maxLongTaskMs = dur;
        if (dur > 200) byPhase[ph].countOver200ms += 1;
        if (dur > 500) byPhase[ph].countOver500ms += 1;
        dedupedSamples.push(e);
      }
      continue;
    }

    totalCount += Number(snap.count || 0);
    maxLongTaskMs = Math.max(maxLongTaskMs, Number(snap.maxLongTaskMs || 0));
    totalLongTaskMs += Number(snap.totalLongTaskMs || 0);
    countOver200ms += Number(snap.countOver200ms || 0);
    countOver500ms += Number(snap.countOver500ms || 0);

    for (const phase of ['boot', 'playing']) {
      const src = snap.byPhase?.[phase];
      if (!src) continue;
      byPhase[phase].count += Number(src.count || 0);
      byPhase[phase].maxLongTaskMs = Math.max(byPhase[phase].maxLongTaskMs, Number(src.maxLongTaskMs || 0));
      byPhase[phase].totalLongTaskMs += Number(src.totalLongTaskMs || 0);
      byPhase[phase].countOver200ms += Number(src.countOver200ms || 0);
      byPhase[phase].countOver500ms += Number(src.countOver500ms || 0);
    }

    if (hasEntries) {
      for (const e of snap.recentEntries) {
        if (!e || !Number.isFinite(e.duration)) continue;
        if (Number.isFinite(e.id)) maxEntryId = Math.max(maxEntryId, Number(e.id));
        seenRecentEntries.push(e);
      }
    }

    if (Array.isArray(snap.samples)) {
      for (const s of snap.samples) {
        if (s && Number.isFinite(s.duration)) dedupedSamples.push(s);
      }
    }
  }

  dedupedSamples.sort((a, b) => b.duration - a.duration);
  const round1 = (v) => Math.round(v * 10) / 10;

  return {
    supported,
    count: totalCount,
    maxLongTaskMs: round1(maxLongTaskMs),
    totalLongTaskMs: round1(totalLongTaskMs),
    countOver200ms,
    countOver500ms,
    lastEntryId: maxEntryId,
    recentEntries: seenRecentEntries.slice(-200),
    byPhase: {
      boot: {
        ...byPhase.boot,
        maxLongTaskMs: round1(byPhase.boot.maxLongTaskMs),
        totalLongTaskMs: round1(byPhase.boot.totalLongTaskMs),
      },
      playing: {
        ...byPhase.playing,
        maxLongTaskMs: round1(byPhase.playing.maxLongTaskMs),
        totalLongTaskMs: round1(byPhase.playing.totalLongTaskMs),
      },
    },
    starvationWarning: maxLongTaskMs > thresholdWarnMs,
    worstSamples: dedupedSamples.slice(0, 10).map((s) => ({
      durationMs: round1(s.duration),
      startTimeMs: round1(s.startTime || 0),
      phase: s.phase || 'boot',
      frame: s.frame || 'main',
    })),
  };
}

/**
 * Compute LongTask delta strictly within a window (before -> after),
 * ensuring maxLongTaskMs reflects ONLY tasks observed inside the window.
 */
export function computeLongTaskDelta(before = {}, after = {}) {
  const addedCount = Math.max(0, Number(after.count || 0) - Number(before.count || 0));
  const addedTotalMs = Math.round(Math.max(0, Number(after.totalLongTaskMs || 0) - Number(before.totalLongTaskMs || 0)) * 10) / 10;
  let windowMaxMs = 0;

  if (addedCount > 0) {
    const beforeId = Number(before.lastEntryId || 0);
    const afterEntries = Array.isArray(after.recentEntries) ? after.recentEntries : [];
    const newEntries = afterEntries.filter((e) => Number(e?.id || 0) > beforeId);
    if (newEntries.length > 0) {
      for (const e of newEntries) {
        if (Number.isFinite(e.duration) && e.duration > windowMaxMs) windowMaxMs = e.duration;
      }
    } else {
      // Fallback if entry buffer rolled over: cap by addedTotalMs
      windowMaxMs = Math.min(addedTotalMs, Number(after.maxLongTaskMs || 0));
    }
  }

  return {
    addedCount,
    addedTotalMs,
    maxLongTaskMs: Math.round(windowMaxMs * 10) / 10,
    sessionMaxLongTaskMs: Math.round(Number(after.maxLongTaskMs || 0) * 10) / 10,
  };
}

/**
 * Aggregate WebAudio health snapshots collected from page + same-origin frames.
 */
export function aggregateAudioSnapshots(snapshots = []) {
  let supported = false;
  let contextCount = 0;
  let totalStarts = 0;
  let pastDueStarts = 0;
  let maxPastDueMs = 0;
  let suspendedCount = 0;
  let decodeErrors = 0;
  const states = [];
  const recentPastDue = [];

  for (const snap of snapshots) {
    if (!snap || typeof snap !== 'object') continue;
    if (snap.supported) supported = true;
    contextCount += Number(snap.contextCount || 0);
    totalStarts += Number(snap.totalStarts || 0);
    pastDueStarts += Number(snap.pastDueStarts || 0);
    maxPastDueMs = Math.max(maxPastDueMs, Number(snap.maxPastDueMs || 0));
    suspendedCount += Number(snap.suspendedCount || 0);
    decodeErrors += Number(snap.decodeErrors || 0);
    if (snap.contextState && snap.contextState !== 'none') {
      states.push(snap.contextState);
    }
    if (Array.isArray(snap.recentPastDue)) {
      for (const item of snap.recentPastDue) recentPastDue.push(item);
    }
  }

  // Prefer 'running' if any active audio context is running, else last known state.
  let contextState = 'none';
  if (states.includes('running')) contextState = 'running';
  else if (states.length) contextState = states[states.length - 1];

  const pastDueRatio = totalStarts > 0 ? Math.round((pastDueStarts / totalStarts) * 10000) / 10000 : 0;
  const audioWarning = pastDueStarts > 0 || decodeErrors > 0;

  return {
    supported,
    contextCount,
    contextState,
    totalStarts,
    pastDueStarts,
    pastDueRatio,
    maxPastDueMs: Math.round(maxPastDueMs * 10) / 10,
    suspendedCount,
    decodeErrors,
    audioWarning,
    recentPastDue: recentPastDue.slice(-10),
  };
}

/**
 * Summarize numeric latency samples (ms).
 */
export function summarizeLatencies(values = []) {
  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  if (!nums.length) {
    return { count: 0, minMs: null, medianMs: null, p95Ms: null, maxMs: null, avgMs: null };
  }
  const pick = (q) => nums[Math.min(nums.length - 1, Math.floor(nums.length * q))];
  const mid = nums.length % 2 === 1
    ? nums[(nums.length - 1) / 2]
    : (nums[nums.length / 2 - 1] + nums[nums.length / 2]) / 2;
  const avg = nums.reduce((a, b) => a + b, 0) / nums.length;
  const r = (v) => Math.round(v * 10) / 10;
  return {
    count: nums.length,
    minMs: r(nums[0]),
    medianMs: r(mid),
    p95Ms: r(pick(0.95)),
    maxMs: r(nums[nums.length - 1]),
    avgMs: r(avg),
  };
}

/**
 * Evaluate Probe B stress-click samples for stuck black scene + frozen canvas heuristics.
 */
export function evaluateStressClickSamples(samples = []) {
  const valid = samples.filter((s) => s && typeof s.upperLumaMean === 'number' && typeof s.lowerLumaMean === 'number');
  if (!valid.length) {
    return {
      sampleCount: 0,
      uniqueHashes: 0,
      changedTransitions: 0,
      blackSceneLitBottomSamples: 0,
      blackSceneStuckTextbox: false,
      frozenUnresponsive: false,
    };
  }

  const hashes = new Set();
  let changedTransitions = 0;
  let blackSceneLitBottomSamples = 0;
  let blackSceneLitBottomAfterClick = 0;

  for (let i = 0; i < valid.length; i += 1) {
    const cur = valid[i];
    if (cur.pixelHash) hashes.add(cur.pixelHash);
    if (i > 0) {
      const prev = valid[i - 1];
      const hashChanged = cur.pixelHash && prev.pixelHash && cur.pixelHash !== prev.pixelHash;
      const lumaChanged = Math.abs(cur.overallLumaMean - prev.overallLumaMean) > 0.004
        || Math.abs(cur.upperLumaMean - prev.upperLumaMean) > 0.004
        || Math.abs(cur.lowerLumaMean - prev.lowerLumaMean) > 0.004;
      if (hashChanged || lumaChanged) changedTransitions += 1;
    }
    const isBlackUpperLitLower = cur.upperLumaMean < 0.015 && cur.lowerLumaMean > 0.05;
    if (isBlackUpperLitLower) {
      blackSceneLitBottomSamples += 1;
      if (i > 0) blackSceneLitBottomAfterClick += 1;
    }
  }

  const blackSceneStuckTextbox = blackSceneLitBottomAfterClick >= 2
    || (valid.length >= 2 && blackSceneLitBottomSamples === valid.length);
  const frozenUnresponsive = valid.length >= 2 && changedTransitions === 0 && hashes.size <= 1;

  return {
    sampleCount: valid.length,
    uniqueHashes: hashes.size,
    changedTransitions,
    blackSceneLitBottomSamples,
    blackSceneStuckTextbox,
    frozenUnresponsive,
  };
}

/**
 * Self-contained pure visual invariant analyzer operating on an RGBA Uint8Array/Uint8ClampedArray.
 *
 * Designed to have ZERO outer closures so it can be run directly in Node unit tests
 * AND serialized into browser pages via addInitScript / evaluate.
 *
 * Returns {
 *   width, height,
 *   lumaMean, lumaStd, p05Luma, p95Luma,
 *   upperLumaMean, upperLumaP95, lowerLumaMean, lowerLumaStd,
 *   pixelHash,
 *   isAllBlack, isAllWhite, isLowVariance,
 *   blackSceneLitBottom,
 *   uniformBoxCandidates,
 *   edgeClipHints,
 *   warnings
 * }
 */
export function computeVisualAuditFromRgba(rgba, width, height, options = {}) {
  const w = Math.max(1, width | 0);
  const h = Math.max(1, height | 0);
  const totalPixels = w * h;
  const luma = new Float32Array(totalPixels);
  const hist = new Uint32Array(256);

  let sum = 0;
  let sumSq = 0;
  let alphaSum = 0;

  // Upper ~68% scene band, lower ~30% dialogue band
  const upperEndRow = Math.max(1, Math.floor(h * 0.68));
  const lowerStartRow = Math.min(h - 1, Math.floor(h * 0.70));
  let upperSum = 0;
  let upperCount = 0;
  const upperHist = new Uint32Array(256);
  let lowerSum = 0;
  let lowerSumSq = 0;
  let lowerCount = 0;

  for (let y = 0; y < h; y += 1) {
    const rowOff = y * w;
    for (let x = 0; x < w; x += 1) {
      const idx = rowOff + x;
      const p = idx * 4;
      const r = rgba[p] || 0;
      const g = rgba[p + 1] || 0;
      const b = rgba[p + 2] || 0;
      const a = rgba[p + 3] ?? 255;
      alphaSum += a;
      const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
      luma[idx] = lum;
      const bin = Math.min(255, Math.max(0, Math.round(lum * 255)));
      hist[bin] += 1;
      sum += lum;
      sumSq += lum * lum;

      if (y < upperEndRow) {
        upperSum += lum;
        upperCount += 1;
        upperHist[bin] += 1;
      }
      if (y >= lowerStartRow) {
        lowerSum += lum;
        lowerSumSq += lum * lum;
        lowerCount += 1;
      }
    }
  }

  const quantileFromHist = (buckets, count, q) => {
    if (count <= 0) return 0;
    const target = Math.max(1, Math.ceil(count * q));
    let acc = 0;
    for (let i = 0; i < 256; i += 1) {
      acc += buckets[i];
      if (acc >= target) return i / 255;
    }
    return 1;
  };

  const lumaMean = totalPixels > 0 ? sum / totalPixels : 0;
  const variance = totalPixels > 0 ? Math.max(0, sumSq / totalPixels - lumaMean * lumaMean) : 0;
  const lumaStd = Math.sqrt(variance);
  const p05Luma = quantileFromHist(hist, totalPixels, 0.05);
  const p95Luma = quantileFromHist(hist, totalPixels, 0.95);

  const upperLumaMean = upperCount > 0 ? upperSum / upperCount : 0;
  const upperLumaP95 = quantileFromHist(upperHist, upperCount, 0.95);
  const lowerLumaMean = lowerCount > 0 ? lowerSum / lowerCount : 0;
  const lowerVar = lowerCount > 0 ? Math.max(0, lowerSumSq / lowerCount - lowerLumaMean * lowerLumaMean) : 0;
  const lowerLumaStd = Math.sqrt(lowerVar);

  // Lightweight 16x9 perceptual hash for frozen-screen comparison
  const gridW = 16;
  const gridH = 9;
  let hashHex = '';
  for (let gy = 0; gy < gridH; gy += 1) {
    const y0 = Math.floor((gy * h) / gridH);
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * h) / gridH));
    for (let gx = 0; gx < gridW; gx += 1) {
      const x0 = Math.floor((gx * w) / gridW);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * w) / gridW));
      let gSum = 0;
      let gCnt = 0;
      for (let yy = y0; yy < y1; yy += 1) {
        const off = yy * w;
        for (let xx = x0; xx < x1; xx += 1) {
          gSum += luma[off + xx];
          gCnt += 1;
        }
      }
      const bucket = Math.min(15, Math.max(0, Math.round((gCnt ? gSum / gCnt : 0) * 15)));
      hashHex += bucket.toString(16);
    }
  }

  // 1) Solid / frozen screen invariants
  const isAllBlack = lumaMean < 0.012 && lumaStd < 0.015 && p95Luma < 0.04;
  const isAllWhite = lumaMean > 0.985 && lumaStd < 0.015 && p05Luma > 0.95;
  const isLowVariance = !isAllBlack && !isAllWhite && lumaStd < 0.012;

  // 2) Black upper scene with lit lower dialogue box
  const blackSceneLitBottom = !isAllBlack && !isAllWhite
    && upperLumaMean < 0.015
    && upperLumaP95 < 0.05
    && lowerLumaMean > 0.05
    && lowerLumaStd > 0.012;

  // 3) Repeated uniform empty box candidates (e.g. choice buttons missing interior text)
  // Scan rows for horizontal segments whose interior is flat (low gradient) and bounded by clear
  // vertical edges; group consecutive matching rows into rectangles, then check for >=2 repeated
  // identical/similar boxes with zero interior text strokes.
  const rawBoxes = [];
  if (!isAllBlack && !isAllWhite && !isLowVariance && w >= 64 && h >= 48) {
    const minBoxW = Math.max(16, Math.floor(w * 0.20));
    const maxBoxW = Math.floor(w * 0.92);
    const minBoxH = Math.max(5, Math.floor(h * 0.035));
    const maxBoxH = Math.max(minBoxH + 2, Math.floor(h * 0.16));
    const yStart = Math.floor(h * 0.08);
    const yEnd = Math.floor(h * 0.92);

    // Find horizontal uniform runs per row
    const rowRuns = new Array(h);
    for (let y = yStart; y < yEnd; y += 1) {
      const off = y * w;
      const runs = [];
      let x = 2;
      while (x < w - 2) {
        const baseLum = luma[off + x];
        let end = x + 1;
        while (end < w - 2 && Math.abs(luma[off + end] - baseLum) <= 0.025) {
          end += 1;
        }
        const len = end - x;
        if (len >= minBoxW && len <= maxBoxW) {
          // Verify exterior contrast on left and right edges (box border / contrast against scene)
          const leftDiff = Math.max(
            Math.abs(luma[off + x - 1] - baseLum),
            Math.abs(luma[off + x - 2] - baseLum),
          );
          const rightDiff = Math.max(
            Math.abs(luma[off + end] - baseLum),
            Math.abs(luma[off + end + 1] - baseLum),
          );
          if (leftDiff > 0.05 && rightDiff > 0.05) {
            runs.push({ x0: x, x1: end, lum: baseLum });
          }
        }
        x = end;
      }
      rowRuns[y] = runs;
    }

    // Track active vertical spans of matching horizontal runs
    let active = [];
    const finished = [];
    for (let y = yStart; y < yEnd; y += 1) {
      const runs = rowRuns[y] || [];
      const nextActive = [];
      const usedRuns = new Set();
      for (const box of active) {
        let matchedIdx = -1;
        for (let i = 0; i < runs.length; i += 1) {
          if (usedRuns.has(i)) continue;
          const r = runs[i];
          if (Math.abs(r.x0 - box.x0) <= 3 && Math.abs(r.x1 - box.x1) <= 3 && Math.abs(r.lum - box.lum) <= 0.03) {
            matchedIdx = i;
            break;
          }
        }
        if (matchedIdx >= 0) {
          usedRuns.add(matchedIdx);
          box.y1 = y + 1;
          nextActive.push(box);
        } else {
          finished.push(box);
        }
      }
      for (let i = 0; i < runs.length; i += 1) {
        if (!usedRuns.has(i)) {
          nextActive.push({ x0: runs[i].x0, x1: runs[i].x1, y0: y, y1: y + 1, lum: runs[i].lum });
        }
      }
      active = nextActive;
    }
    for (const box of active) finished.push(box);

    // Filter candidate boxes by height, top/bottom border contrast, and flat interior
    for (const b of finished) {
      const bw = b.x1 - b.x0;
      const bh = b.y1 - b.y0;
      if (bh < minBoxH || bh > maxBoxH) continue;
      if (b.y0 < 2 || b.y1 >= h - 2) continue;

      // Check top and bottom edges have visible contrast against outside
      let topContrast = 0;
      let botContrast = 0;
      let edgeSamples = 0;
      const stepX = Math.max(1, Math.floor(bw / 16));
      for (let xx = b.x0 + 2; xx < b.x1 - 2; xx += stepX) {
        const tDiff = Math.max(
          Math.abs(luma[(b.y0 - 1) * w + xx] - b.lum),
          Math.abs(luma[(b.y0 - 2) * w + xx] - b.lum),
        );
        const bDiff = Math.max(
          Math.abs(luma[b.y1 * w + xx] - b.lum),
          Math.abs(luma[(b.y1 + 1) * w + xx] - b.lum),
        );
        if (tDiff > 0.05) topContrast += 1;
        if (bDiff > 0.05) botContrast += 1;
        edgeSamples += 1;
      }
      if (edgeSamples < 4 || topContrast / edgeSamples < 0.6 || botContrast / edgeSamples < 0.6) continue;

      // Check interior variance & high-contrast text-like pixel ratio (inset by 2px)
      const ix0 = b.x0 + 2;
      const ix1 = b.x1 - 2;
      const iy0 = b.y0 + 1;
      const iy1 = b.y1 - 1;
      if (ix1 <= ix0 + 4 || iy1 <= iy0 + 2) continue;

      let iSum = 0;
      let iSumSq = 0;
      let iCount = 0;
      let iEdges = 0;
      for (let yy = iy0; yy < iy1; yy += 1) {
        const off = yy * w;
        for (let xx = ix0; xx < ix1; xx += 1) {
          const v = luma[off + xx];
          iSum += v;
          iSumSq += v * v;
          iCount += 1;
          if (xx + 1 < ix1 && Math.abs(luma[off + xx + 1] - v) > 0.08) iEdges += 1;
        }
      }
      const iMean = iCount > 0 ? iSum / iCount : 0;
      const iStd = iCount > 0 ? Math.sqrt(Math.max(0, iSumSq / iCount - iMean * iMean)) : 0;
      const iEdgeRatio = iCount > 0 ? iEdges / iCount : 0;

      if (iStd < 0.025 && iEdgeRatio < 0.008) {
        rawBoxes.push({
          x: b.x0,
          y: b.y0,
          width: bw,
          height: bh,
          lum: Math.round(iMean * 1000) / 1000,
          interiorStd: Math.round(iStd * 10000) / 10000,
          interiorEdgeRatio: Math.round(iEdgeRatio * 10000) / 10000,
        });
      }
    }
  }

  // Group repeated boxes of similar width, height, x-alignment, and luma (characteristic of empty choice menus)
  const uniformBoxCandidates = [];
  if (rawBoxes.length >= 2) {
    const visited = new Set();
    for (let i = 0; i < rawBoxes.length; i += 1) {
      if (visited.has(i)) continue;
      const base = rawBoxes[i];
      const group = [base];
      visited.add(i);
      for (let j = i + 1; j < rawBoxes.length; j += 1) {
        if (visited.has(j)) continue;
        const cand = rawBoxes[j];
        const sameSize = Math.abs(cand.width - base.width) <= Math.max(4, w * 0.025)
          && Math.abs(cand.height - base.height) <= Math.max(3, h * 0.02);
        const sameLum = Math.abs(cand.lum - base.lum) <= 0.06;
        const alignedX = Math.abs(cand.x - base.x) <= Math.max(6, w * 0.04);
        if (sameSize && sameLum && alignedX) {
          group.push(cand);
          visited.add(j);
        }
      }
      if (group.length >= 2) {
        for (const g of group) {
          uniformBoxCandidates.push({
            x: g.x,
            y: g.y,
            width: g.width,
            height: g.height,
            normalizedBox: {
              x: Math.round((g.x / w) * 1000) / 1000,
              y: Math.round((g.y / h) * 1000) / 1000,
              width: Math.round((g.width / w) * 1000) / 1000,
              height: Math.round((g.height / h) * 1000) / 1000,
            },
            interiorLuma: g.lum,
            interiorStd: g.interiorStd,
            interiorEdgeRatio: g.interiorEdgeRatio,
            groupSize: group.length,
          });
        }
      }
    }
  }

  // 4) Edge clipping hints: crisp text-like high-frequency strokes touching EXACT outermost 0px edge.
  // Supports optional native-resolution 2px strips (options.nativeEdgeStrips) so 4x downscaling
  // (e.g. 1280x720 -> 320x180) never misclassifies normal HUD bars or footers 4-8px inset as clipped.
  const edgeClipHints = [];
  const inspectNativeStrip = (edgeName, stripRgba, stripW, stripH, outerRowIdx, innerRowIdx, contrastThresh) => {
    if (!stripRgba || stripW < 64 || stripH < 1) return;
    const marginX = Math.floor(stripW * 0.05);
    const xEnd = stripW - marginX;
    const lumAt = (row, x) => {
      const p = (row * stripW + x) * 4;
      return (0.2126 * (stripRgba[p] || 0) + 0.7152 * (stripRgba[p + 1] || 0) + 0.0722 * (stripRgba[p + 2] || 0)) / 255;
    };

    const maxStrokePx = Math.max(4, Math.min(12, Math.round(stripW / 120)));
    let transitions = 0;
    let narrowStrokes = 0;
    let continuedStrokes = 0;
    let lastFlipX = -999;
    let firstX = -1;
    let lastX = -1;
    let prevLum = lumAt(outerRowIdx, marginX);

    for (let x = marginX + 1; x < xEnd; x += 1) {
      const curLum = lumAt(outerRowIdx, x);
      const diff = Math.abs(curLum - prevLum);
      if (diff >= contrastThresh) {
        transitions += 1;
        if (x - lastFlipX <= maxStrokePx) {
          narrowStrokes += 1;
          if (innerRowIdx >= 0 && innerRowIdx < stripH) {
            const innerDiff = Math.abs(lumAt(innerRowIdx, x) - lumAt(innerRowIdx, x - 1));
            if (innerDiff >= contrastThresh * 0.65) continuedStrokes += 1;
          } else {
            continuedStrokes += 1;
          }
        }
        lastFlipX = x;
        if (firstX < 0) firstX = x;
        lastX = x;
      }
      prevLum = curLum;
    }

    const minTransitions = stripW >= 600 ? 12 : 8;
    const minNarrow = stripW >= 600 ? 6 : 4;
    if (transitions >= minTransitions && narrowStrokes >= minNarrow && continuedStrokes >= Math.max(3, Math.floor(minNarrow / 2))) {
      edgeClipHints.push({
        edge: edgeName,
        row: edgeName === 'top' ? 0 : (options.nativeHeight ? options.nativeHeight - 1 : h - 1),
        nativeResolutionChecked: Boolean(options.nativeEdgeStrips),
        transitions,
        narrowStrokes,
        spanNormalized: {
          xStart: Math.round((firstX / stripW) * 1000) / 1000,
          xEnd: Math.round((lastX / stripW) * 1000) / 1000,
        },
        reason: `Detected ${transitions} crisp high-contrast narrow transitions touching the exact ${edgeName} 0px edge`,
      });
    }
  };

  if (!isAllBlack && !isAllWhite && !isLowVariance) {
    const contrastThresh = Number(options.edgeContrastThreshold ?? 0.42);
    const nativeStrips = options.nativeEdgeStrips;
    if (nativeStrips && nativeStrips.width >= 64 && nativeStrips.stripHeight >= 2) {
      inspectNativeStrip('top', nativeStrips.topRgba, nativeStrips.width, nativeStrips.stripHeight, 0, 1, contrastThresh);
      inspectNativeStrip(
        'bottom',
        nativeStrips.bottomRgba,
        nativeStrips.width,
        nativeStrips.stripHeight,
        nativeStrips.stripHeight - 1,
        nativeStrips.stripHeight - 2,
        contrastThresh,
      );
    } else if (!options.skipDownscaledEdgeClip && w >= 64 && h >= 48) {
      // Fallback when caller provides a full-res RGBA directly (e.g. unit tests)
      inspectNativeStrip('top', rgba, w, h, 0, 1, contrastThresh);
      inspectNativeStrip('bottom', rgba, w, h, h - 1, h - 2, contrastThresh);
    }
  }

  const warnings = [];
  if (isAllBlack) {
    warnings.push({
      code: 'all_black_frame',
      severity: 'high',
      reason: `Canvas appears completely black (lumaMean=${lumaMean.toFixed(4)}, lumaStd=${lumaStd.toFixed(4)})`,
    });
  } else if (isAllWhite) {
    warnings.push({
      code: 'all_white_frame',
      severity: 'high',
      reason: `Canvas appears completely white (lumaMean=${lumaMean.toFixed(4)}, lumaStd=${lumaStd.toFixed(4)})`,
    });
  } else if (isLowVariance) {
    warnings.push({
      code: 'low_variance_frame',
      severity: 'medium',
      reason: `Canvas has near-uniform solid color (lumaMean=${lumaMean.toFixed(4)}, lumaStd=${lumaStd.toFixed(4)})`,
    });
  }

  if (blackSceneLitBottom) {
    warnings.push({
      code: 'black_scene_lit_bottom',
      severity: 'high',
      reason: `Upper 68% scene is near-black (mean=${upperLumaMean.toFixed(4)}) while lower 30% dialogue band is lit (mean=${lowerLumaMean.toFixed(4)})`,
      metrics: {
        upperLumaMean: Math.round(upperLumaMean * 10000) / 10000,
        lowerLumaMean: Math.round(lowerLumaMean * 10000) / 10000,
      },
    });
  }

  if (uniformBoxCandidates.length >= 2) {
    warnings.push({
      code: 'empty_choice_box_candidate',
      severity: 'medium',
      reason: `Detected ${uniformBoxCandidates.length} repeated uniform bordered boxes with near-zero interior text strokes`,
      boxes: uniformBoxCandidates.map((b) => b.normalizedBox),
    });
  }

  for (const hint of edgeClipHints) {
    warnings.push({
      code: `edge_clip_${hint.edge}`,
      severity: 'low',
      reason: hint.reason,
      spanNormalized: hint.spanNormalized,
    });
  }

  const r4 = (v) => Math.round(v * 10000) / 10000;
  return {
    width: w,
    height: h,
    alphaMean: totalPixels > 0 ? r4(alphaSum / (totalPixels * 255)) : 0,
    lumaMean: r4(lumaMean),
    lumaStd: r4(lumaStd),
    p05Luma: r4(p05Luma),
    p95Luma: r4(p95Luma),
    upperLumaMean: r4(upperLumaMean),
    upperLumaP95: r4(upperLumaP95),
    lowerLumaMean: r4(lowerLumaMean),
    lowerLumaStd: r4(lowerLumaStd),
    pixelHash: hashHex,
    isAllBlack,
    isAllWhite,
    isLowVariance,
    blackSceneLitBottom,
    uniformBoxCandidates,
    edgeClipHints,
    warnings,
  };
}

/**
 * Generates the lightweight init script string injected into pages and same-origin frames
 * at t=0 via Playwright addInitScript().
 *
 * Installs:
 *  - Probe A: PerformanceObserver('longtask') with boot/playing phase breakdown
 *  - Probe C: Read-only WebAudio telemetry (AudioContext + AudioBufferSourceNode.start + decodeAudioData)
 *  - Probe D: Exposes computeVisualAuditFromRgba on window.__retromProbe for zero-IPC in-page audits
 */
export function buildInitProbeScript() {
  return `(() => {
  if (window.__retromProbeInstalled) return;
  window.__retromProbeInstalled = true;

  const isTop = (() => { try { return window.self === window.top; } catch { return false; } })();
  const sameOriginChild = (() => {
    if (isTop) return false;
    try {
      return Boolean(window.top && window.top.document);
    } catch {
      return false;
    }
  })();
  const frameLabel = isTop ? 'main' : (sameOriginChild ? 'same_origin_iframe' : 'cross_origin_iframe');

  const initPhaseBucket = () => ({
    count: 0,
    maxLongTaskMs: 0,
    totalLongTaskMs: 0,
    countOver200ms: 0,
    countOver500ms: 0,
  });

  const longTaskState = {
    supported: typeof PerformanceObserver === 'function',
    sameOriginChild,
    phase: 'boot',
    count: 0,
    maxLongTaskMs: 0,
    totalLongTaskMs: 0,
    countOver200ms: 0,
    countOver500ms: 0,
    lastEntryId: 0,
    byPhase: {
      boot: initPhaseBucket(),
      playing: initPhaseBucket(),
    },
    samples: [],
    recentEntries: [],
  };

  // Same-origin iframes share the exact same main thread as window.top; observe longtask
  // only in the top-level window (or cross-origin isolated frames) to prevent 2x double-counting.
  if (typeof PerformanceObserver === 'function' && !sameOriginChild) {
    const recordEntry = (entry) => {
      const dur = Number(entry.duration || 0);
      if (!Number.isFinite(dur) || dur <= 0) return;
      const ph = longTaskState.phase === 'playing' ? 'playing' : 'boot';
      const bucket = longTaskState.byPhase[ph];
      longTaskState.lastEntryId += 1;
      longTaskState.count += 1;
      longTaskState.totalLongTaskMs += dur;
      if (dur > longTaskState.maxLongTaskMs) longTaskState.maxLongTaskMs = dur;
      if (dur > 200) longTaskState.countOver200ms += 1;
      if (dur > 500) longTaskState.countOver500ms += 1;

      bucket.count += 1;
      bucket.totalLongTaskMs += dur;
      if (dur > bucket.maxLongTaskMs) bucket.maxLongTaskMs = dur;
      if (dur > 200) bucket.countOver200ms += 1;
      if (dur > 500) bucket.countOver500ms += 1;

      const startTime = Number(entry.startTime || 0);
      const absStartMs = Math.round((performance.timeOrigin || 0) + startTime);
      const item = {
        id: longTaskState.lastEntryId,
        duration: dur,
        startTime,
        absStartMs,
        phase: ph,
        frame: frameLabel,
      };
      longTaskState.recentEntries.push(item);
      if (longTaskState.recentEntries.length > 200) {
        longTaskState.recentEntries.splice(0, longTaskState.recentEntries.length - 160);
      }

      if (dur >= 100 || longTaskState.samples.length < 40) {
        longTaskState.samples.push(item);
        if (longTaskState.samples.length > 80) {
          longTaskState.samples.sort((a, b) => b.duration - a.duration);
          longTaskState.samples.length = 40;
        }
      }
    };

    try {
      const obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) recordEntry(entry);
      });
      try {
        obs.observe({ type: 'longtask', buffered: true });
      } catch {
        obs.observe({ entryTypes: ['longtask'] });
      }
    } catch {
      longTaskState.supported = false;
    }
  }

  // Probe C: Read-only WebAudio health monitor (NEVER alters playback arguments or behavior)
  const audioState = {
    supported: typeof window.AudioContext === 'function' || typeof window.webkitAudioContext === 'function',
    contextCount: 0,
    contextState: 'none',
    totalStarts: 0,
    pastDueStarts: 0,
    maxPastDueMs: 0,
    suspendedCount: 0,
    decodeErrors: 0,
    recentPastDue: [],
  };

  const trackContext = (ctx) => {
    if (!ctx || ctx.__retromTracked) return;
    try {
      Object.defineProperty(ctx, '__retromTracked', { value: true, enumerable: false });
    } catch {
      // ignore
    }
    audioState.contextCount += 1;
    try {
      audioState.contextState = ctx.state || 'unknown';
      if (ctx.state === 'suspended') audioState.suspendedCount += 1;
      ctx.addEventListener?.('statechange', () => {
        try {
          audioState.contextState = ctx.state || 'unknown';
          if (ctx.state === 'suspended') audioState.suspendedCount += 1;
        } catch {
          // ignore
        }
      });
    } catch {
      // ignore
    }
  };

  const wrapAudioCtor = (propName) => {
    const Orig = window[propName];
    if (typeof Orig !== 'function' || Orig.__retromWrapped) return;
    try {
      const ProxyCtor = new Proxy(Orig, {
        construct(target, args, newTarget) {
          const instance = Reflect.construct(target, args, newTarget);
          trackContext(instance);
          return instance;
        },
      });
      ProxyCtor.__retromWrapped = true;
      window[propName] = ProxyCtor;
    } catch {
      // Ignore non-configurable AudioContext environments.
    }
  };

  wrapAudioCtor('AudioContext');
  wrapAudioCtor('webkitAudioContext');

  try {
    const proto = window.AudioBufferSourceNode && window.AudioBufferSourceNode.prototype;
    if (proto && typeof proto.start === 'function' && !proto.start.__retromWrapped) {
      const origStart = proto.start;
      const wrappedStart = function (...args) {
        try {
          audioState.totalStarts += 1;
          const ctx = this && this.context;
          if (ctx) {
            if (!ctx.__retromTracked) trackContext(ctx);
            audioState.contextState = ctx.state || audioState.contextState;
            const when = args.length > 0 ? args[0] : undefined;
            if (typeof when === 'number' && Number.isFinite(when) && when > 0 && typeof ctx.currentTime === 'number' && ctx.currentTime > 0) {
              const delta = ctx.currentTime - when;
              if (delta > 0.005) {
                audioState.pastDueStarts += 1;
                const pastDueMs = delta * 1000;
                if (pastDueMs > audioState.maxPastDueMs) audioState.maxPastDueMs = pastDueMs;
                if (audioState.recentPastDue.length < 20) {
                  audioState.recentPastDue.push({
                    when: Math.round(when * 1000) / 1000,
                    currentTime: Math.round(ctx.currentTime * 1000) / 1000,
                    pastDueMs: Math.round(pastDueMs * 10) / 10,
                    frame: frameLabel,
                  });
                }
              }
            }
          }
        } catch {
          // Telemetry must never break audio playback.
        }
        return origStart.apply(this, args);
      };
      wrappedStart.__retromWrapped = true;
      proto.start = wrappedStart;
    }
  } catch {
    // ignore
  }

  try {
    const baseProto = (window.BaseAudioContext && window.BaseAudioContext.prototype)
      || (window.AudioContext && window.AudioContext.prototype);
    if (baseProto && typeof baseProto.decodeAudioData === 'function' && !baseProto.decodeAudioData.__retromWrapped) {
      const origDecode = baseProto.decodeAudioData;
      const wrappedDecode = function (audioData, successCb, errorCb) {
        let counted = false;
        const markErr = () => {
          if (!counted) {
            counted = true;
            audioState.decodeErrors += 1;
          }
        };
        const wrappedErrCb = typeof errorCb === 'function'
          ? function (...errArgs) { markErr(); return errorCb.apply(this, errArgs); }
          : undefined;
        let ret;
        if (arguments.length >= 3) {
          ret = origDecode.call(this, audioData, successCb, wrappedErrCb);
        } else if (arguments.length === 2) {
          ret = origDecode.call(this, audioData, successCb);
        } else {
          ret = origDecode.call(this, audioData);
        }
        if (ret && typeof ret.then === 'function') {
          ret.then(undefined, () => { markErr(); });
        }
        return ret;
      };
      wrappedDecode.__retromWrapped = true;
      baseProto.decodeAudioData = wrappedDecode;
    }
  } catch {
    // ignore
  }

  const computeVisualAuditFromRgba = ${computeVisualAuditFromRgba.toString()};

  window.__retromProbe = {
    setPhase(phase) {
      longTaskState.phase = phase === 'playing' ? 'playing' : 'boot';
    },
    getPhase() {
      return longTaskState.phase;
    },
    getLongTasks() {
      return {
        supported: longTaskState.supported,
        sameOriginChild: longTaskState.sameOriginChild,
        phase: longTaskState.phase,
        count: longTaskState.count,
        maxLongTaskMs: longTaskState.maxLongTaskMs,
        totalLongTaskMs: longTaskState.totalLongTaskMs,
        countOver200ms: longTaskState.countOver200ms,
        countOver500ms: longTaskState.countOver500ms,
        lastEntryId: longTaskState.lastEntryId,
        byPhase: {
          boot: { ...longTaskState.byPhase.boot },
          playing: { ...longTaskState.byPhase.playing },
        },
        samples: longTaskState.samples.slice(),
        recentEntries: longTaskState.recentEntries.slice(-200),
      };
    },
    getAudioHealth() {
      return {
        supported: audioState.supported,
        contextCount: audioState.contextCount,
        contextState: audioState.contextState,
        totalStarts: audioState.totalStarts,
        pastDueStarts: audioState.pastDueStarts,
        maxPastDueMs: audioState.maxPastDueMs,
        suspendedCount: audioState.suspendedCount,
        decodeErrors: audioState.decodeErrors,
        recentPastDue: audioState.recentPastDue.slice(-10),
      };
    },
    auditCanvas(maxWidth = 320) {
      const canvas = document.querySelector('canvas#canvas') || document.querySelector('canvas');
      if (!canvas || !canvas.width || !canvas.height) {
        return { ok: false, reason: 'no_canvas' };
      }
      const origW = canvas.width;
      const origH = canvas.height;
      const scale = Math.min(1, maxWidth / origW);
      const tw = Math.max(16, Math.round(origW * scale));
      const th = Math.max(16, Math.round(origH * scale));
      const tmp = document.createElement('canvas');
      tmp.width = tw;
      tmp.height = th;
      const ctx = tmp.getContext('2d', { willReadFrequently: true });
      if (!ctx) return { ok: false, reason: 'no_2d_context' };
      try {
        ctx.drawImage(canvas, 0, 0, tw, th);
        const img = ctx.getImageData(0, 0, tw, th);

        // Extract exact native-resolution 2px top & bottom edge strips to avoid 4x downscale edge-clip false positives
        let nativeEdgeStrips = null;
        if (origW >= 64 && origH >= 48) {
          const stripCanvas = document.createElement('canvas');
          stripCanvas.width = origW;
          stripCanvas.height = 2;
          const sctx = stripCanvas.getContext('2d', { willReadFrequently: true });
          if (sctx) {
            sctx.drawImage(canvas, 0, 0, origW, 2, 0, 0, origW, 2);
            const topRgba = sctx.getImageData(0, 0, origW, 2).data;
            sctx.clearRect(0, 0, origW, 2);
            sctx.drawImage(canvas, 0, origH - 2, origW, 2, 0, 0, origW, 2);
            const bottomRgba = sctx.getImageData(0, 0, origW, 2).data;
            nativeEdgeStrips = { width: origW, stripHeight: 2, topRgba, bottomRgba };
          }
        }

        const audit = computeVisualAuditFromRgba(img.data, tw, th, {
          nativeHeight: origH,
          nativeEdgeStrips,
          skipDownscaledEdgeClip: true,
        });
        return {
          ok: true,
          source: 'direct_canvas',
          canvasPixels: { width: origW, height: origH },
          ...audit,
        };
      } catch (err) {
        return { ok: false, reason: err && err.message ? err.message : String(err) };
      }
    },
    computeVisualAuditFromRgba,
  };
})();`;
}


/**
 * Parse --shots argument ("label:path,label2:path2" or array of specs) into [{ label, path }].
 */
export function parseShotSpecs(raw) {
  if (Array.isArray(raw)) {
    return raw
      .map((item, idx) => {
        if (typeof item === 'string') {
          const parsed = parseShotSpecs(item);
          return parsed[0] || null;
        }
        if (item && typeof item === 'object' && item.path) {
          return {
            label: String(item.label || `shot_${idx + 1}`),
            path: String(item.path),
          };
        }
        return null;
      })
      .filter(Boolean);
  }
  const text = String(raw || '').trim();
  if (!text) return [];
  return text
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part, idx) => {
      const colonIdx = part.indexOf(':');
      // Only treat prefix before ':' as label if it looks like a label (no path separator and >1 char)
      if (colonIdx > 1 && !part.slice(0, colonIdx).includes('/') && !part.slice(0, colonIdx).includes('\\')) {
        return {
          label: part.slice(0, colonIdx).trim(),
          path: part.slice(colonIdx + 1).trim(),
        };
      }
      const base = part.split(/[\\/]/).pop() || `shot_${idx + 1}`;
      return {
        label: base.replace(/\.(?:webp|png|jpe?g)$/i, ''),
        path: part,
      };
    })
    .filter((item) => Boolean(item.path));
}

/**
 * Classify a game's sweep / recipe telemetry into CLEAN | WARN_NEEDS_REVIEW | FAIL
 * with concise human- and LLM-readable reasons[].
 */
export function classifyTriageResult(result = {}) {
  const reasons = [];
  let verdict = 'CLEAN';
  const escalate = (level, reason) => {
    if (reason && !reasons.includes(reason)) reasons.push(reason);
    if (level === 'FAIL') verdict = 'FAIL';
    else if (level === 'WARN_NEEDS_REVIEW' && verdict !== 'FAIL') verdict = 'WARN_NEEDS_REVIEW';
  };

  const open = result.open || {};
  const bootProbe = result.bootProbe || open.bootProbe || {};
  const stress = result.stress || result.stressClick || null;
  const audit = result.visualAudit || result.audit || stress?.afterVisualAudit || null;
  const diag = result.telemetry || open.telemetry || {};
  const audio = result.audioHealth || open.audioHealth || {};
  const longTasks = result.longTasks || open.longTasks || {};

  // Hard FAIL conditions
  if (result.error) {
    escalate('FAIL', `runner_error:${String(result.error).slice(0, 120)}`);
  }
  if (open.ok === false || (open.bootStatus && open.bootStatus !== 'running')) {
    escalate('FAIL', `boot_${open.bootStatus || 'failed'}${open.bootError ? `:${String(open.bootError).slice(0, 100)}` : ''}`);
  }
  if ((diag.pageErrorCount || 0) > 0) {
    escalate('FAIL', `page_errors:${diag.pageErrorCount}`);
  }
  if (audit?.ok) {
    if (audit.isAllBlack) escalate('FAIL', 'visual:all_black_frame');
    if (audit.isAllWhite) escalate('FAIL', 'visual:all_white_frame');
    if (audit.blackSceneLitBottom) escalate('FAIL', 'visual:black_scene_lit_bottom');
  }
  if (stress) {
    if (stress.ok === false) escalate('FAIL', 'stress_click_failed');
    if (stress.blackSceneStuckTextbox) escalate('FAIL', 'stress:black_scene_stuck_textbox');
    if (stress.frozenUnresponsive) escalate('FAIL', 'stress:frozen_unresponsive');
  }

  // WARN_NEEDS_REVIEW conditions
  if (bootProbe.starvationWarning) {
    escalate('WARN_NEEDS_REVIEW', `boot_starvation:maxLT=${bootProbe.maxLongTaskMs ?? longTasks.maxLongTaskMs ?? '?'}ms`);
  }
  if ((diag.consoleErrorCount || 0) > 0) {
    escalate('WARN_NEEDS_REVIEW', `console_errors:${diag.consoleErrorCount}`);
  }
  if ((diag.gpuValidationWarningCount || 0) > 0) {
    escalate('WARN_NEEDS_REVIEW', `gpu_warnings:${diag.gpuValidationWarningCount}`);
  }
  if ((diag.httpErrorCount || 0) > 0) {
    escalate('WARN_NEEDS_REVIEW', `http_errors:${diag.httpErrorCount}`);
  }
  if (audio.audioWarning) {
    escalate(
      'WARN_NEEDS_REVIEW',
      `audio_warning:pastDue=${audio.pastDueStarts || 0},decodeErr=${audio.decodeErrors || 0}`,
    );
  }
  if (audit?.ok && !audit.isAllBlack && typeof audit.lumaMean === 'number' && audit.lumaMean < 0.05) {
    escalate('WARN_NEEDS_REVIEW', `visual:dark_or_modal_blocked(luma=${audit.lumaMean})`);
  }
  const advance = result.advance || null;
  if (advance?.unchangedOnDarkScreen) {
    escalate('WARN_NEEDS_REVIEW', 'advance:unchanged_on_dark_or_modal_screen');
  } else if (
    advance?.unchangedFromBoot &&
    stress?.canvasFrameDelta &&
    stress.canvasFrameDelta.uniqueHashes <= 1
  ) {
    escalate('WARN_NEEDS_REVIEW', 'advance:no_visual_progress_after_boot');
  }
  if (audit?.ok && Array.isArray(audit.warnings)) {
    for (const w of audit.warnings) {
      if (!w?.code) continue;
      if (['all_black_frame', 'all_white_frame', 'black_scene_lit_bottom'].includes(w.code)) continue;
      escalate('WARN_NEEDS_REVIEW', `visual:${w.code}`);
    }
  }
  if (stress?.fps && typeof stress.fps.avg === 'number' && stress.fps.avg > 0 && stress.fps.avg < 20) {
    escalate('WARN_NEEDS_REVIEW', `low_stress_fps:${stress.fps.avg}`);
  }

  const metrics = {
    bootStatus: open.bootStatus ?? (open.ok ? 'running' : 'unknown'),
    bootMs: open.bootMs ?? null,
    bootFpsAvg: open.fps?.avg_fps ?? null,
    stressFpsAvg: stress?.fps?.avg ?? null,
    stressFpsMin: stress?.fps?.min ?? null,
    maxLongTaskMs: longTasks.maxLongTaskMs ?? bootProbe.maxLongTaskMs ?? null,
    toolbarClicks: bootProbe.toolbarClicksOkTotal ?? null,
    toolbarMedianMs: bootProbe.toolbarMedianMs ?? null,
    audioState: audio.contextState ?? null,
    audioPastDue: audio.pastDueStarts ?? 0,
    consoleErrors: diag.consoleErrorCount ?? 0,
    pageErrors: diag.pageErrorCount ?? 0,
    gpuWarnings: diag.gpuValidationWarningCount ?? 0,
    visualWarnings: Array.isArray(audit?.warnings) ? audit.warnings.map((w) => w.code) : [],
  };

  return {
    verdict,
    reasons,
    metrics,
  };
}

/**
 * Slim verbose daemon/CLI JSON down to <= ~25 lines of high-signal verdicts, metrics,
 * warnings, and artifact paths so stdout never bloats LLM context.
 */
export function summarizeCliOutput(cmd, data, options = {}) {
  const detailPath = options.detailPath || null;
  if (!data || typeof data !== 'object') return data;

  const baseMeta = detailPath ? { detail_json: detailPath } : {};

  if (cmd === 'contact-sheet') {
    return {
      ok: data.ok,
      contact_sheet: data.contact_sheet || null,
      width: data.width ?? null,
      height: data.height ?? null,
      bytes: data.bytes ?? null,
      tileCount: data.tileCount ?? 0,
      ...baseMeta,
    };
  }

  if (cmd === 'run-recipe') {
    const triage = data.triage || classifyTriageResult(data);
    return {
      ok: Boolean(data.ok),
      gameId: data.gameId || null,
      verdict: triage.verdict,
      reasons: triage.reasons,
      metrics: triage.metrics,
      contact_sheet: data.contact_sheet || null,
      screenshots: data.screenshots || [],
      ...baseMeta,
    };
  }

  if (cmd === 'open' || cmd === 'boot-probe' || cmd === 'reload-save' || cmd === 'restore-preview') {
    const open = cmd === 'boot-probe' && data.open ? data.open : data;
    const bp = open.bootProbe || data;
    const diag = open.telemetry || data.telemetry || {};
    return {
      ok: Boolean(data.ok),
      bootStatus: open.bootStatus ?? data.bootStatus ?? null,
      bootError: open.bootError ?? null,
      bootMs: open.bootMs ?? data.bootMs ?? null,
      purpose: open.purpose ?? null,
      coreId: open.coreId ?? null,
      saveId: open.saveId ?? null,
      gpu: open.gpu?.gpuMode ?? data.gpu?.gpuMode ?? null,
      isSwiftShader: open.gpu?.isSwiftShader ?? data.gpu?.isSwiftShader ?? null,
      fpsAvg: open.fps?.avg_fps ?? null,
      maxLongTaskMs: bp.maxLongTaskMs ?? open.longTasks?.maxLongTaskMs ?? null,
      toolbarClicks: bp.toolbarClicksOkTotal ?? null,
      toolbarMedianMs: bp.toolbarMedianMs ?? null,
      starvationWarning: Boolean(bp.starvationWarning),
      audioState: open.audioHealth?.contextState ?? data.audioHealth?.contextState ?? null,
      audioPastDue: open.audioHealth?.pastDueStarts ?? data.audioHealth?.pastDueStarts ?? 0,
      consoleErrors: diag.consoleErrorCount ?? 0,
      pageErrors: diag.pageErrorCount ?? 0,
      gpuWarnings: diag.gpuValidationWarningCount ?? 0,
      preferred_path: open.screenshot?.preferred_path ?? null,
      ...baseMeta,
    };
  }

  if (cmd === 'sync-save') {
    return {
      ok: Boolean(data.ok),
      alreadyAutoSynced: Boolean(data.alreadyAutoSynced),
      mode: data.mode ?? null,
      reason: data.reason ?? null,
      saveApiStatus: data.saveApiEvent?.status ?? null,
      restorePreviewAvailable: data.runtime?.restorePreviewAvailable ?? null,
      ...baseMeta,
    };
  }

  if (cmd === 'oneshot') {
    const openSummary = data.open ? summarizeCliOutput('open', data.open) : null;
    const actSummary = data.act ? summarizeCliOutput('act', data.act) : null;
    return {
      ok: Boolean(data.open?.ok),
      gpu: data.init?.gpu_mode ?? null,
      isSwiftShader: data.init?.isSwiftShader ?? null,
      title: data.info?.game?.title ?? null,
      open: openSummary,
      act: actSummary,
      ...baseMeta,
    };
  }

  if (cmd === 'stress-click') {
    return {
      ok: Boolean(data.ok),
      clicksSent: data.clicksSent ?? 0,
      fps: data.fps
        ? { avg: data.fps.avg, min: data.fps.min, p95: data.fps.p95, maxFrameMs: data.fps.maxFrameMs, hitchesOver50ms: data.fps.hitchesOver50ms }
        : null,
      uniqueHashes: data.canvasFrameDelta?.uniqueHashes ?? 0,
      blackSceneStuckTextbox: Boolean(data.blackSceneStuckTextbox),
      frozenUnresponsive: Boolean(data.frozenUnresponsive),
      longTasksDelta: data.longTasksDelta ?? null,
      newConsoleErrors: data.newConsoleErrors ?? 0,
      newPageErrors: data.newPageErrors ?? 0,
      newGpuWarnings: data.newGpuValidationWarnings ?? 0,
      preferred_path: data.screenshot?.preferred_path ?? null,
      ...baseMeta,
    };
  }

  if (cmd === 'visual-audit') {
    return {
      ok: Boolean(data.ok),
      source: data.source ?? null,
      lumaMean: data.lumaMean ?? null,
      upperLumaMean: data.upperLumaMean ?? null,
      lowerLumaMean: data.lowerLumaMean ?? null,
      isAllBlack: Boolean(data.isAllBlack),
      isAllWhite: Boolean(data.isAllWhite),
      isLowVariance: Boolean(data.isLowVariance),
      blackSceneLitBottom: Boolean(data.blackSceneLitBottom),
      warnings: Array.isArray(data.warnings) ? data.warnings.map((w) => ({ code: w.code, severity: w.severity, reason: w.reason })) : [],
      preferred_path: data.screenshot?.preferred_path ?? null,
      ...baseMeta,
    };
  }

  if (cmd === 'health' || cmd === 'logs' || cmd === 'state' || cmd === 'status') {
    const diag = data.telemetry || {};
    return {
      ok: data.ok ?? true,
      currentGameId: data.currentGameId ?? null,
      gpu: data.gpu?.gpuMode ?? data.gpu_mode ?? null,
      isSwiftShader: data.gpu?.isSwiftShader ?? data.isSwiftShader ?? null,
      fallbackReason: data.gpu?.fallbackReason ?? data.fallback_reason ?? null,
      maxLongTaskMs: data.longTasks?.maxLongTaskMs ?? null,
      starvationWarning: Boolean(data.longTasks?.starvationWarning),
      audioState: data.audioHealth?.contextState ?? null,
      audioStarts: data.audioHealth?.totalStarts ?? 0,
      audioPastDue: data.audioHealth?.pastDueStarts ?? 0,
      audioWarning: Boolean(data.audioHealth?.audioWarning),
      consoleErrors: data.consoleErrorCount ?? diag.consoleErrorCount ?? 0,
      consoleWarnings: data.consoleWarningCount ?? diag.consoleWarningCount ?? 0,
      pageErrors: data.pageErrorCount ?? diag.pageErrorCount ?? 0,
      gpuWarnings: data.gpuValidationWarningCount ?? diag.gpuValidationWarningCount ?? 0,
      ...baseMeta,
    };
  }

  if (cmd === 'act') {
    const shots = (data.results || [])
      .map((r) => r.shot?.preferred_path || r.audit?.screenshot?.preferred_path || r.stress?.screenshot?.preferred_path)
      .filter(Boolean);
    const diag = data.telemetry || {};
    return {
      ok: Boolean(data.ok),
      stepsExecuted: Array.isArray(data.results) ? data.results.length : 0,
      screenshots: shots,
      consoleErrors: diag.consoleErrorCount ?? 0,
      pageErrors: diag.pageErrorCount ?? 0,
      gpuWarnings: diag.gpuValidationWarningCount ?? 0,
      ...baseMeta,
    };
  }

  if (cmd === 'shot') {
    return {
      name: data.name ?? null,
      preferred_path: data.preferred_path ?? null,
      width: data.width ?? null,
      height: data.height ?? null,
      luma_mean: data.luma_mean ?? null,
      is_black_screen: data.is_black_screen ?? null,
      ...baseMeta,
    };
  }

  if (cmd === 'info') {
    return {
      gameId: data.game?.id ?? null,
      title: data.game?.title ?? null,
      status: data.game?.status ?? null,
      platformId: data.game?.platformId ?? null,
      launches: Array.isArray(data.launches?.items) ? data.launches.items.map((i) => ({ id: i.id, label: i.label })) : [],
      savesCount: Array.isArray(data.saves?.items) ? data.saves.items.length : 0,
      ...baseMeta,
    };
  }

  return { ...data, ...baseMeta };
}
