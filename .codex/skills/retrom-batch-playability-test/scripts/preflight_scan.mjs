#!/usr/bin/env node
/**
 * Probe E — Zero-Dependency Preflight Static-Scan & Feature Coverage Matrix CLI.
 *
 * Reads ZIP Central Directory headers directly (NEVER extracts multi-GB archives!)
 * across a directory of game ZIPs (or single ZIP / unpacked directory) to:
 *   1. Classify archive, patch, video, effect, font, and executable indicators.
 *   2. Build a Feature Coverage Matrix highlighting 0-coverage blind spots.
 *   3. Optionally invoke a core repository's static scanner (e.g. static-scan.mjs,
 *      scan-games.py) and merge its blockers/warnings into the report.
 *
 * Usage:
 *   node preflight_scan.mjs --dir <zip-dir-or-file> [--core <core>] \
 *     [--core-repo <path>] [--out <json-path>] [--max-zips <n>]
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);

const EOCD_SIG = 0x06054b50;
const ZIP64_LOC_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const CD_FILE_SIG = 0x02014b50;

const VIDEO_EXTS = new Set(['.mpg', '.mpeg', '.avi', '.wmv', '.ogv', '.mp4', '.webm', '.mkv']);
const FONT_EXTS = new Set(['.ttf', '.otf', '.ttc', '.woff', '.woff2']);
const HOOK_DLL_NAMES = new Set([
  'dinput8.dll', 'version.dll', 'winmm.dll', 'dsound.dll', 'dxgi.dll',
  'd3d9.dll', 'wsock32.dll', 'iphlpapi.dll', 'msimg32.dll', 'ole32.dll',
  'usp10.dll', 'gdi32.dll', 'advapi32.dll', 'krkr_universal_patch.dll',
]);

const STANDARD_RUNTIME_DLL_DIR_RE = /(?:^|\/)(?:lib\/py\d+-windows-[^/]+|lib\/windows-[^/]+|lib\/[^/]*win[^/]*|dlls|bin\/win\d*)\//i;
const STANDARD_RUNTIME_DLL_NAME_RE = /^(?:libpython|librenpython|libgles|libegl|libgl|libvulkan|libcrypto|libssl|libffi|liblzma|libbz2|libzstd|libfreetype|libharfbuzz|libpng|libjpeg|libwebp|libogg|libvorbis|libopus|libgcc|libstdc\+\+|libwinpthread|python\d+|vcruntime\d*|msvcp\d*|ucrtbase|api-ms-win-|d3d\d+|d3dcompiler|sdl\d*|avcodec|avformat|avutil|swscale|swresample|openal|ffmpeg|vulkan-|icudtl|nw|v8).+\.dll$/i;

export function isStandardRuntimeDll(lowerPath, baseName) {
  // Never exempt DLLs placed directly inside a game/ content directory (e.g. disguised Ren'Py RPA)
  if (/(?:^|\/)game\/[^/]+\.dll$/i.test(lowerPath)) return false;
  return STANDARD_RUNTIME_DLL_DIR_RE.test(lowerPath) || STANDARD_RUNTIME_DLL_NAME_RE.test(baseName);
}

const TRACKED_FEATURES = [
  { key: 'retrom_metadata', label: '.retrom/ metadata', cores: ['all'] },
  { key: 'retrom_launches', label: '.retrom/launches/*.json', cores: ['all'] },
  { key: 'retrom_patches', label: '.retrom/patches/', cores: ['all'] },
  { key: 'uif_config', label: 'uif_config.json (UIF patch)', cores: ['kirikiri2', 'bgi', 'ethornell', 'catsystem2', 'artemis'] },
  { key: 'sjis_ext', label: 'sjis_ext.bin (SJIS extension)', cores: ['catsystem2', 'bgi', 'ethornell', 'kirikiri2', 'shiinario'] },
  { key: 'multi_exe', label: 'Multi-EXE package (>1 .exe)', cores: ['all'] },
  { key: 'hook_dll', label: 'Hook / proxy DLL candidate', cores: ['all'] },
  { key: 'rpa_archive', label: 'Ren\'Py .rpa archive', cores: ['renpy'] },
  { key: 'disguised_dll_or_blend', label: 'Disguised .dll (>=5MB) or .blend', cores: ['renpy', 'kirikiri2', 'catsystem2', 'bgi'] },
  { key: 'xp3_archive', label: 'KiriKiri .xp3 archive', cores: ['kirikiri2'] },
  { key: 'pfs_archive', label: 'Artemis .pfs archive', cores: ['artemis'] },
  { key: 'ypf_archive', label: 'YU-RIS .ypf archive', cores: ['yuris'] },
  { key: 'arc_archive', label: '.arc archive (BGI/WOLF/etc)', cores: ['bgi', 'ethornell', 'wolf', 'softpal'] },
  { key: 'int_archive', label: 'CatSystem2 .int archive', cores: ['catsystem2'] },
  { key: 'war_archive', label: 'ShiinaRio .war archive', cores: ['shiinario'] },
  { key: 'patch_archives', label: 'Explicit patch archive (patch*/cn/chs)', cores: ['all'] },
  { key: 'video_files', label: 'Video files (.mpg/.avi/.wmv/.ogv/etc)', cores: ['all'] },
  { key: 'video_alpha_mask', label: 'Video + companion _m alpha mask', cores: ['catsystem2', 'kirikiri2', 'bgi', 'artemis'] },
  { key: 'efk_effects', label: 'Effekseer .efk/.efkefc effects', cores: ['catsystem2', 'kirikiri2', 'artemis'] },
  { key: 'psb_emote', label: 'E-mote / M2 .psb/.psz assets', cores: ['catsystem2', 'kirikiri2', 'artemis'] },
  { key: 'bundled_fonts', label: 'Bundled fonts (.ttf/.otf/.ttc)', cores: ['all'] },
];

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });
let sjisDecoder = null;
try {
  sjisDecoder = new TextDecoder('shift_jis');
} catch {
  sjisDecoder = null;
}

function decodeZipFilename(buf, flags) {
  const isUtf8 = (flags & 0x0800) !== 0;
  if (isUtf8) {
    return buf.toString('utf8');
  }
  try {
    return utf8FatalDecoder.decode(buf);
  } catch {
    if (sjisDecoder) {
      try {
        return sjisDecoder.decode(buf);
      } catch {
        // Fall through to latin1.
      }
    }
    return buf.toString('latin1');
  }
}

/**
 * Minimal zero-dependency ZIP Central Directory parser (supports ZIP32 & ZIP64).
 * Reads ONLY the EOCD tail and Central Directory buffer — never extracts file payloads.
 */
export async function readZipCentralDirectory(zipPath) {
  const fh = await fsp.open(zipPath, 'r');
  try {
    const st = await fh.stat();
    const fileSize = st.size;
    if (fileSize < 22) {
      throw new Error(`File too small to be a ZIP archive (${fileSize} bytes)`);
    }

    // Search backwards for End of Central Directory (max comment = 65535 bytes + 22 bytes header)
    const tailLen = Math.min(fileSize, 65535 + 22);
    const tailBuf = Buffer.allocUnsafe(tailLen);
    await fh.read(tailBuf, 0, tailLen, fileSize - tailLen);

    let eocdOffsetInTail = -1;
    for (let i = tailLen - 22; i >= 0; i -= 1) {
      if (tailBuf.readUInt32LE(i) === EOCD_SIG) {
        const commentLen = tailBuf.readUInt16LE(i + 20);
        if (i + 22 + commentLen <= tailLen) {
          eocdOffsetInTail = i;
          break;
        }
      }
    }
    if (eocdOffsetInTail < 0) {
      throw new Error('ZIP End of Central Directory (EOCD) signature not found');
    }

    const eocdFilePos = fileSize - tailLen + eocdOffsetInTail;
    let totalEntries = tailBuf.readUInt16LE(eocdOffsetInTail + 10);
    let cdSize = tailBuf.readUInt32LE(eocdOffsetInTail + 12);
    let cdOffset = tailBuf.readUInt32LE(eocdOffsetInTail + 16);
    let isZip64 = false;

    // Check for ZIP64 EOCD Locator immediately before standard EOCD
    if (
      (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) &&
      eocdFilePos >= 20
    ) {
      const locBuf = Buffer.allocUnsafe(20);
      await fh.read(locBuf, 0, 20, eocdFilePos - 20);
      if (locBuf.readUInt32LE(0) === ZIP64_LOC_SIG) {
        const zip64EocdOffset = Number(locBuf.readBigUInt64LE(8));
        if (zip64EocdOffset >= 0 && zip64EocdOffset + 56 <= fileSize) {
          const z64Buf = Buffer.allocUnsafe(56);
          await fh.read(z64Buf, 0, 56, zip64EocdOffset);
          if (z64Buf.readUInt32LE(0) === ZIP64_EOCD_SIG) {
            isZip64 = true;
            totalEntries = Number(z64Buf.readBigUInt64LE(32));
            cdSize = Number(z64Buf.readBigUInt64LE(40));
            cdOffset = Number(z64Buf.readBigUInt64LE(48));
          }
        }
      }
    }

    if (cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > fileSize) {
      throw new Error(`Invalid Central Directory range (offset=${cdOffset}, size=${cdSize}, fileSize=${fileSize})`);
    }
    if (cdSize > 256 * 1024 * 1024) {
      throw new Error(`Central Directory exceeds safety limit (${cdSize} bytes)`);
    }

    const cdBuf = Buffer.allocUnsafe(cdSize);
    let bytesReadTotal = 0;
    while (bytesReadTotal < cdSize) {
      const { bytesRead } = await fh.read(cdBuf, bytesReadTotal, cdSize - bytesReadTotal, cdOffset + bytesReadTotal);
      if (bytesRead <= 0) break;
      bytesReadTotal += bytesRead;
    }

    const entries = [];
    let pos = 0;
    while (pos + 46 <= bytesReadTotal) {
      const sig = cdBuf.readUInt32LE(pos);
      if (sig !== CD_FILE_SIG) break;

      const flags = cdBuf.readUInt16LE(pos + 8);
      const method = cdBuf.readUInt16LE(pos + 10);
      let compressedSize = cdBuf.readUInt32LE(pos + 20);
      let uncompressedSize = cdBuf.readUInt32LE(pos + 24);
      const nameLen = cdBuf.readUInt16LE(pos + 28);
      const extraLen = cdBuf.readUInt16LE(pos + 30);
      const commentLen = cdBuf.readUInt16LE(pos + 32);

      const nameStart = pos + 46;
      const extraStart = nameStart + nameLen;
      const nextPos = extraStart + extraLen + commentLen;
      if (nextPos > bytesReadTotal) break;

      const rawName = decodeZipFilename(cdBuf.subarray(nameStart, extraStart), flags);
      const normalizedPath = rawName.replace(/\\/g, '/').replace(/^\/+/, '');

      // Parse ZIP64 extra field (0x0001) if sizes are 0xffffffff
      if ((uncompressedSize === 0xffffffff || compressedSize === 0xffffffff) && extraLen >= 4) {
        let ep = extraStart;
        const extraEnd = extraStart + extraLen;
        while (ep + 4 <= extraEnd) {
          const headerId = cdBuf.readUInt16LE(ep);
          const dataSize = cdBuf.readUInt16LE(ep + 2);
          ep += 4;
          if (ep + dataSize > extraEnd) break;
          if (headerId === 0x0001) {
            let zp = ep;
            if (uncompressedSize === 0xffffffff && zp + 8 <= ep + dataSize) {
              uncompressedSize = Number(cdBuf.readBigUInt64LE(zp));
              zp += 8;
            }
            if (compressedSize === 0xffffffff && zp + 8 <= ep + dataSize) {
              compressedSize = Number(cdBuf.readBigUInt64LE(zp));
            }
            break;
          }
          ep += dataSize;
        }
      }

      entries.push({
        path: normalizedPath,
        isDirectory: normalizedPath.endsWith('/'),
        method,
        compressedSize,
        uncompressedSize,
      });

      pos = nextPos;
    }

    return {
      zipPath,
      fileSize,
      isZip64,
      declaredEntries: totalEntries,
      entries,
    };
  } finally {
    await fh.close();
  }
}

async function listDirectoryEntries(rootDir) {
  const entries = [];
  const walk = async (dir, relPrefix) => {
    const items = await fsp.readdir(dir, { withFileTypes: true });
    for (const item of items) {
      const abs = path.join(dir, item.name);
      const rel = relPrefix ? `${relPrefix}/${item.name}` : item.name;
      if (item.isDirectory()) {
        entries.push({ path: `${rel}/`, isDirectory: true, method: 0, compressedSize: 0, uncompressedSize: 0 });
        await walk(abs, rel);
      } else if (item.isFile()) {
        const st = await fsp.stat(abs);
        entries.push({
          path: rel,
          isDirectory: false,
          method: 0,
          compressedSize: st.size,
          uncompressedSize: st.size,
        });
      }
    }
  };
  await walk(rootDir, '');
  return entries;
}

/**
 * Classify archive/patch/engine/media/font indicators from an array of file entries.
 */
export function classifyGameEntries(entries = []) {
  const files = entries.filter((e) => e && !e.isDirectory);
  const pathsLower = files.map((f) => ({
    raw: f.path,
    lower: String(f.path || '').toLowerCase(),
    base: path.posix.basename(String(f.path || '').toLowerCase()),
    ext: path.posix.extname(String(f.path || '').toLowerCase()),
    size: Number(f.uncompressedSize || f.compressedSize || 0),
  }));

  const retromFiles = [];
  const retromLaunches = [];
  const retromPatches = [];
  const uifConfigs = [];
  const sjisExts = [];
  const exes = [];
  const dlls = [];
  const hookDlls = [];
  const rpaArchives = [];
  const disguisedArchives = [];
  const archiveCounts = {
    xp3: 0,
    pfs: 0,
    ypf: 0,
    arc: 0,
    int: 0,
    war: 0,
    rpa: 0,
    wolf: 0,
    dxa: 0,
    pak: 0,
  };
  const patchArchives = [];
  const videos = [];
  const videoBaseSet = new Set();
  const videoMaskCandidates = [];
  const efkFiles = [];
  const psbFiles = [];
  const bundledFonts = [];

  for (const f of pathsLower) {
    const segs = f.lower.split('/');
    if (segs.includes('.retrom')) {
      retromFiles.push(f.raw);
      if (f.lower.includes('.retrom/launches/') && f.ext === '.json') {
        retromLaunches.push(f.raw);
      }
      if (f.lower.includes('.retrom/patches/')) {
        retromPatches.push(f.raw);
      }
    }

    if (f.base === 'uif_config.json') uifConfigs.push(f.raw);
    if (f.base === 'sjis_ext.bin') sjisExts.push(f.raw);

    if (f.ext === '.exe') exes.push(f.raw);
    if (f.ext === '.dll') {
      dlls.push({ path: f.raw, size: f.size });
      if (HOOK_DLL_NAMES.has(f.base) || /(?:hook|patch|inject|locale|crack|chs|cht|cn)/i.test(f.base)) {
        hookDlls.push(f.raw);
      }
      // Flag disguised archives: DLL placed inside game/ OR non-runtime DLL >= 5MB.
      // Standard engine/Python/ANGLE/FFmpeg runtime DLLs under lib/ etc. are excluded.
      const isGameDirDll = /(?:^|\/)game\/[^/]+\.dll$/i.test(f.lower);
      if (isGameDirDll || (f.size >= 5 * 1024 * 1024 && !isStandardRuntimeDll(f.lower, f.base))) {
        disguisedArchives.push({ path: f.raw, ext: '.dll', size: f.size });
      }
    }
    if (f.ext === '.blend') {
      disguisedArchives.push({ path: f.raw, ext: '.blend', size: f.size });
    }

    if (f.ext === '.rpa') {
      rpaArchives.push(f.raw);
      archiveCounts.rpa += 1;
    } else if (f.ext === '.xp3') archiveCounts.xp3 += 1;
    else if (f.ext === '.pfs') archiveCounts.pfs += 1;
    else if (f.ext === '.ypf') archiveCounts.ypf += 1;
    else if (f.ext === '.arc') archiveCounts.arc += 1;
    else if (f.ext === '.int') archiveCounts.int += 1;
    else if (f.ext === '.war') archiveCounts.war += 1;
    else if (f.ext === '.wolf') archiveCounts.wolf += 1;
    else if (f.ext === '.dxa') archiveCounts.dxa += 1;
    else if (f.ext === '.pak') archiveCounts.pak += 1;

    if (
      ['.xp3', '.pfs', '.ypf', '.arc', '.int', '.war', '.rpa', '.dat', '.bin'].includes(f.ext) &&
      /(?:^|[/_.-])(patch\d*|chs|cht|zh|cn|漢化|汉化|中文)/i.test(f.base)
    ) {
      patchArchives.push(f.raw);
    }

    if (VIDEO_EXTS.has(f.ext)) {
      videos.push(f.raw);
      const stem = f.base.slice(0, -f.ext.length);
      const dir = path.posix.dirname(f.lower);
      videoBaseSet.add(`${dir}::${stem}`);
      if (stem.endsWith('_m')) {
        videoMaskCandidates.push({ raw: f.raw, dir, baseStem: stem.slice(0, -2) });
      }
    }

    if (f.ext === '.efk' || f.ext === '.efkefc') efkFiles.push(f.raw);
    if (f.ext === '.psb' || f.ext === '.psz') psbFiles.push(f.raw);
    if (FONT_EXTS.has(f.ext)) bundledFonts.push(f.raw);
  }

  const videoAlphaMasks = videoMaskCandidates
    .filter((c) => videoBaseSet.has(`${c.dir}::${c.baseStem}`))
    .map((c) => c.raw);

  const features = {
    retrom_metadata: retromFiles.length > 0,
    retrom_launches: retromLaunches.length > 0,
    retrom_patches: retromPatches.length > 0,
    uif_config: uifConfigs.length > 0,
    sjis_ext: sjisExts.length > 0,
    multi_exe: exes.length > 1,
    hook_dll: hookDlls.length > 0,
    rpa_archive: archiveCounts.rpa > 0,
    disguised_dll_or_blend: disguisedArchives.length > 0,
    xp3_archive: archiveCounts.xp3 > 0,
    pfs_archive: archiveCounts.pfs > 0,
    ypf_archive: archiveCounts.ypf > 0,
    arc_archive: archiveCounts.arc > 0,
    int_archive: archiveCounts.int > 0,
    war_archive: archiveCounts.war > 0,
    patch_archives: patchArchives.length > 0 || retromPatches.length > 0,
    video_files: videos.length > 0,
    video_alpha_mask: videoAlphaMasks.length > 0,
    efk_effects: efkFiles.length > 0,
    psb_emote: psbFiles.length > 0,
    bundled_fonts: bundledFonts.length > 0,
  };

  return {
    fileCount: files.length,
    exeCount: exes.length,
    exes: exes.slice(0, 15),
    dllCount: dlls.length,
    hookDlls: hookDlls.slice(0, 15),
    disguisedArchives: disguisedArchives.slice(0, 15),
    archiveCounts,
    retromLaunches: retromLaunches.slice(0, 10),
    retromPatches: retromPatches.slice(0, 10),
    uifConfigs: uifConfigs.slice(0, 5),
    sjisExts: sjisExts.slice(0, 5),
    patchArchives: patchArchives.slice(0, 15),
    videoCount: videos.length,
    videoSample: videos.slice(0, 10),
    videoAlphaMasks: videoAlphaMasks.slice(0, 10),
    efkCount: efkFiles.length,
    psbCount: psbFiles.length,
    bundledFonts: bundledFonts.slice(0, 15),
    features,
  };
}

/**
 * Build a Feature Coverage Matrix across all scanned games and surface 0-coverage blind spots.
 */
export function buildFeatureCoverageMatrix(games = [], options = {}) {
  const core = String(options.core || '').trim().toLowerCase();
  const total = games.length;
  const matrix = {};
  const zeroCoverageBlindSpots = [];
  const coreRelevantBlindSpots = [];

  for (const spec of TRACKED_FEATURES) {
    const matched = [];
    for (const g of games) {
      if (g?.indicators?.features?.[spec.key]) {
        matched.push(g.filename || g.name);
      }
    }
    const count = matched.length;
    const pct = total > 0 ? Math.round((count / total) * 1000) / 10 : 0;
    const covered = count > 0;
    const relevantToCore = !core || spec.cores.includes('all') || spec.cores.includes(core);

    matrix[spec.key] = {
      label: spec.label,
      count,
      total,
      pct,
      covered,
      relevantToCore,
      sampleGames: matched.slice(0, 10),
    };

    if (!covered) {
      zeroCoverageBlindSpots.push(spec.key);
      if (relevantToCore) {
        coreRelevantBlindSpots.push(spec.key);
      }
    }
  }

  return {
    core: core || null,
    totalGames: total,
    matrix,
    zeroCoverageBlindSpots,
    coreRelevantBlindSpots,
  };
}

/**
 * Discover and invoke an existing static-scan script inside --core-repo (if present).
 */
export async function runCoreStaticScanner(coreRepoPath, targetDir, options = {}) {
  const absRepo = path.resolve(coreRepoPath);
  const scriptsDir = path.join(absRepo, 'scripts');
  if (!fs.existsSync(scriptsDir)) {
    return { invoked: false, reason: `scripts directory not found in ${absRepo}` };
  }

  const preferred = [
    'static-scan.mjs',
    'static-scan.js',
    'scan-games.py',
    'static-scan.py',
  ];
  let chosen = null;
  for (const name of preferred) {
    const p = path.join(scriptsDir, name);
    if (fs.existsSync(p)) {
      chosen = p;
      break;
    }
  }
  if (!chosen) {
    const all = fs.readdirSync(scriptsDir).filter((f) => /^static-scan\./i.test(f));
    if (all.length) chosen = path.join(scriptsDir, all[0]);
  }
  if (!chosen) {
    return { invoked: false, reason: `No static-scan.* or scan-games.py found in ${scriptsDir}` };
  }

  const ext = path.extname(chosen).toLowerCase();
  const cmd = ext === '.py' ? 'python3' : process.execPath;
  const timeoutMs = Number(options.timeoutMs ?? 180_000);
  const startedAt = Date.now();

  let scriptSrc = '';
  try {
    scriptSrc = fs.readFileSync(chosen, 'utf8');
  } catch {
    scriptSrc = '';
  }

  let tmpOutputPath = null;
  let tmpSymlinkDir = null;
  let scanTarget = path.resolve(targetDir);
  // If --dir is a single archive file, wrap it in a temporary single-file symlink directory
  // for Python/directory-expecting scanners (cleaned up in finally).
  if (ext === '.py') {
    try {
      if (fs.statSync(scanTarget).isFile()) {
        tmpSymlinkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'retrom_scan_single_'));
        fs.symlinkSync(scanTarget, path.join(tmpSymlinkDir, path.basename(scanTarget)));
        scanTarget = tmpSymlinkDir;
      }
    } catch {
      // Fall back to passing scanTarget directly.
    }
  }

  let cmdArgs;
  if (ext === '.py') {
    cmdArgs = [chosen];
    if (scriptSrc.includes('--json')) cmdArgs.push('--json');
    cmdArgs.push(scanTarget);
  } else {
    // Inspect script CLI flags generically so heavy scanners (e.g. catsystem2-web/scripts/static-scan.mjs)
    // run fast in metadata-only mode and write JSON to a temp file without stdout maxBuffer risk.
    cmdArgs = [chosen, scanTarget];
    // Note: in scanners like catsystem2-web/scripts/static-scan.mjs, 0 means unlimited!
    // Pass 1 for fast preflight sampling without decoding thousands of HG3/PSZ assets.
    if (scriptSrc.includes('--hg3-limit')) cmdArgs.push('--hg3-limit', '1');
    if (scriptSrc.includes('--emote-limit')) cmdArgs.push('--emote-limit', '1');
    if (scriptSrc.includes('--quiet')) cmdArgs.push('--quiet');
    if (scriptSrc.includes('--output')) {
      tmpOutputPath = path.join(os.tmpdir(), `retrom_static_scan_${process.pid}_${Date.now()}.json`);
      cmdArgs.push('--output', tmpOutputPath);
    } else {
      cmdArgs.push('--json');
    }
  }

  try {
    const { stdout, stderr } = await execFileAsync(cmd, cmdArgs, {
      cwd: absRepo,
      timeout: timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
    });
    const elapsedMs = Date.now() - startedAt;
    let parsed = null;
    if (tmpOutputPath && fs.existsSync(tmpOutputPath)) {
      try {
        parsed = JSON.parse(fs.readFileSync(tmpOutputPath, 'utf8'));
      } catch {
        parsed = null;
      }
    }
    const trimmed = String(stdout || '').trim();
    if (!parsed && trimmed) {
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        // Some scanners print text before JSON; attempt last JSON object/array extraction.
        const firstBrace = trimmed.indexOf('{');
        const lastBrace = trimmed.lastIndexOf('}');
        if (firstBrace >= 0 && lastBrace > firstBrace) {
          try {
            parsed = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
          } catch {
            parsed = null;
          }
        }
      }
    }

    // Normalize array-format scanner outputs (e.g. renpy-web/scripts/scan-games.py --json)
    if (Array.isArray(parsed)) {
      const warningSummary = {};
      const normalizedGames = [];
      for (const item of parsed) {
        if (!item || typeof item !== 'object') continue;
        const label = String(item.file || item.label || item.filename || item.name || '');
        const itemWarnings = [];
        for (const [k, v] of Object.entries(item)) {
          if (['file', 'label', 'filename', 'name', 'path', 'save_directory', 'loose_rpy_rpyc_pairs'].includes(k)) continue;
          const active = (Array.isArray(v) && v.length > 0)
            || (typeof v === 'number' && v > 0)
            || (v === true);
          if (active) {
            const detail = Array.isArray(v) ? v.length : v;
            itemWarnings.push({ code: k, value: detail });
            if (!warningSummary[k]) warningSummary[k] = [];
            if (label) warningSummary[k].push(label);
          }
        }
        normalizedGames.push({
          label,
          warnings: itemWarnings,
          blockers: [],
          raw: item,
        });
      }
      return {
        invoked: true,
        script: chosen,
        args: cmdArgs.slice(1),
        ok: true,
        elapsedMs,
        format: 'json_array',
        blockerSummary: {},
        warningSummary,
        games: normalizedGames,
        summary: {
          total: normalizedGames.length,
          passed: normalizedGames.filter((g) => g.warnings.length === 0).length,
          failed: normalizedGames.filter((g) => g.warnings.length > 0).length,
        },
        stderr: stderr ? String(stderr).slice(0, 2000) : null,
      };
    }

    if (parsed && typeof parsed === 'object') {
      return {
        invoked: true,
        script: chosen,
        args: cmdArgs.slice(1),
        ok: true,
        elapsedMs,
        format: 'json',
        blockerSummary: parsed.blockerSummary || {},
        warningSummary: parsed.warningSummary || {},
        games: Array.isArray(parsed.games) ? parsed.games : [],
        summary: {
          total: parsed.total ?? null,
          passed: parsed.passed ?? null,
          failed: parsed.failed ?? null,
        },
        stderr: stderr ? String(stderr).slice(0, 2000) : null,
      };
    }

    const lines = `${stdout || ''}\n${stderr || ''}`
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const warnings = lines.filter((l) => /warn|error|fail|blocker|unsupported|missing/i.test(l)).slice(0, 100);
    return {
      invoked: true,
      script: chosen,
      args: cmdArgs.slice(1),
      ok: true,
      elapsedMs,
      format: 'text',
      warnings,
      lineCount: lines.length,
    };
  } catch (err) {
    const elapsedMs = Date.now() - startedAt;
    const timedOut = Boolean(err?.killed && (err?.signal === 'SIGTERM' || elapsedMs >= timeoutMs - 500));
    return {
      invoked: true,
      script: chosen,
      args: cmdArgs.slice(1),
      ok: false,
      elapsedMs,
      timedOut,
      signal: err?.signal ?? null,
      exitCode: typeof err?.code === 'number' ? err.code : null,
      error: timedOut
        ? `Core static scanner timed out after ${timeoutMs}ms (increase via --scanner-timeout <ms>)`
        : (err instanceof Error ? err.message : String(err)),
      stdoutSample: err?.stdout ? String(err.stdout).slice(0, 1500) : null,
      stderrSample: err?.stderr ? String(err.stderr).slice(0, 1500) : null,
    };
  } finally {
    if (tmpOutputPath) {
      try { fs.unlinkSync(tmpOutputPath); } catch { /* ignore */ }
    }
    if (tmpSymlinkDir) {
      try { fs.rmSync(tmpSymlinkDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

/**
 * Run complete preflight scan over a ZIP file, a directory of ZIPs, or unpacked game dir(s).
 */
export async function scanPreflight({
  dir,
  core = '',
  coreRepo = '',
  maxZips = 0,
  scannerTimeoutMs = 180_000,
} = {}) {
  if (!dir) throw new Error('--dir is required');
  const absTarget = path.resolve(dir);
  const st = await fsp.stat(absTarget);

  const targets = [];
  if (st.isFile()) {
    targets.push({ type: 'zip', path: absTarget, filename: path.basename(absTarget) });
  } else if (st.isDirectory()) {
    const items = (await fsp.readdir(absTarget, { withFileTypes: true }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const zips = items.filter((i) => i.isFile() && /\.zip$/i.test(i.name));
    if (zips.length > 0) {
      const limited = maxZips > 0 ? zips.slice(0, maxZips) : zips;
      for (const z of limited) {
        targets.push({ type: 'zip', path: path.join(absTarget, z.name), filename: z.name });
      }
    } else {
      // Check if directory contains subdirectories of unpacked games or is itself a single game dir
      const subdirs = items.filter((i) => i.isDirectory() && !i.name.startsWith('.'));
      const hasGameFilesHere = items.some((i) => i.isFile() && /\.(exe|xp3|pfs|ypf|arc|int|war|rpa)$/i.test(i.name));
      if (hasGameFilesHere || subdirs.length === 0) {
        targets.push({ type: 'dir', path: absTarget, filename: path.basename(absTarget) });
      } else {
        const limited = maxZips > 0 ? subdirs.slice(0, maxZips) : subdirs;
        for (const d of limited) {
          targets.push({ type: 'dir', path: path.join(absTarget, d.name), filename: d.name });
        }
      }
    }
  }

  const games = [];
  for (const t of targets) {
    if (t.type === 'zip') {
      try {
        const cd = await readZipCentralDirectory(t.path);
        const indicators = classifyGameEntries(cd.entries);
        games.push({
          filename: t.filename,
          path: t.path,
          kind: 'zip',
          ok: true,
          fileSizeBytes: cd.fileSize,
          isZip64: cd.isZip64,
          entryCount: cd.entries.length,
          indicators,
          scannerWarnings: [],
          scannerBlockers: [],
        });
      } catch (err) {
        games.push({
          filename: t.filename,
          path: t.path,
          kind: 'zip',
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          indicators: null,
          scannerWarnings: [],
          scannerBlockers: [],
        });
      }
    } else {
      const entries = await listDirectoryEntries(t.path);
      const indicators = classifyGameEntries(entries);
      games.push({
        filename: t.filename,
        path: t.path,
        kind: 'directory',
        ok: true,
        entryCount: entries.length,
        indicators,
        scannerWarnings: [],
        scannerBlockers: [],
      });
    }
  }

  let coreStaticScan = null;
  if (coreRepo) {
    coreStaticScan = await runCoreStaticScanner(coreRepo, absTarget, { timeoutMs: scannerTimeoutMs });
    if (coreStaticScan?.invoked && coreStaticScan.ok && Array.isArray(coreStaticScan.games)) {
      const byLabel = new Map();
      for (const sg of coreStaticScan.games) {
        const label = String(sg.label || sg.filename || sg.name || '').trim();
        if (label) {
          byLabel.set(label.toLowerCase(), sg);
          byLabel.set(path.basename(label).toLowerCase(), sg);
          byLabel.set(path.basename(label, path.extname(label)).toLowerCase(), sg);
        }
      }
      for (const g of games) {
        const keyFull = g.filename.toLowerCase();
        const keyStem = path.basename(g.filename, path.extname(g.filename)).toLowerCase();
        const matched = byLabel.get(keyFull) || byLabel.get(keyStem);
        if (matched) {
          if (Array.isArray(matched.warnings)) g.scannerWarnings = matched.warnings;
          if (Array.isArray(matched.blockers)) g.scannerBlockers = matched.blockers;
        }
      }
    }
  }

  const coverage = buildFeatureCoverageMatrix(games.filter((g) => g.ok), { core });

  return {
    scannedAt: new Date().toISOString(),
    targetDir: absTarget,
    core: core || null,
    totalTargets: games.length,
    parsedOk: games.filter((g) => g.ok).length,
    parseErrors: games.filter((g) => !g.ok).length,
    featureCoverageMatrix: coverage.matrix,
    zeroCoverageBlindSpots: coverage.zeroCoverageBlindSpots,
    coreRelevantBlindSpots: coverage.coreRelevantBlindSpots,
    coreStaticScan,
    games,
  };
}

export function parseArgs(argv) {
  const flags = {};
  const positionals = [];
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
  return { flags, positionals };
}

function printHelp() {
  console.log(`Retrom Preflight Static-Scan & Feature Coverage Matrix CLI

Usage:
  node ${path.basename(__filename)} --dir <zip-dir-or-file> [options]

Options:
  --dir <path>             Directory of game ZIPs, single ZIP file, or unpacked game dir (required)
  --core <coreId>          Optional target core ID to highlight core-relevant 0-coverage blind spots
  --core-repo <path>       Optional core repository path; auto-runs scripts/static-scan.* or scan-games.py
  --out <json-path>        Write full JSON report to file (prints compact summary to stdout)
  --stdout-full            Print full JSON to stdout even when --out is set
  --max-zips <n>           Cap number of archives scanned (0 = unlimited)
  --scanner-timeout <ms>   Core static scanner timeout in ms (default: 180000; alias: --timeout-ms)
  -h, --help               Show this help message
`);
}

export function buildCompactPreflightSummary(report, outPath = null) {
  const coveredFeatures = {};
  for (const [k, v] of Object.entries(report.featureCoverageMatrix || {})) {
    if (v && v.count > 0) {
      coveredFeatures[k] = { count: v.count, pct: v.pct };
    }
  }
  const coreStaticScanSummary = report.coreStaticScan
    ? {
      invoked: report.coreStaticScan.invoked,
      ok: report.coreStaticScan.ok,
      elapsedMs: report.coreStaticScan.elapsedMs ?? null,
      timedOut: report.coreStaticScan.timedOut ?? false,
      summary: report.coreStaticScan.summary ?? null,
      blockerCategories: report.coreStaticScan.blockerSummary ? Object.keys(report.coreStaticScan.blockerSummary) : [],
      warningCategories: report.coreStaticScan.warningSummary ? Object.keys(report.coreStaticScan.warningSummary) : [],
      error: report.coreStaticScan.error ?? null,
    }
    : null;

  return {
    scannedAt: report.scannedAt,
    targetDir: report.targetDir,
    core: report.core,
    outFile: outPath,
    totalTargets: report.totalTargets,
    parsedOk: report.parsedOk,
    parseErrors: report.parseErrors,
    coveredFeatures,
    zeroCoverageBlindSpots: report.zeroCoverageBlindSpots,
    coreRelevantBlindSpots: report.coreRelevantBlindSpots,
    coreStaticScan: coreStaticScanSummary,
  };
}

async function main() {
  const { flags, positionals } = parseArgs(process.argv.slice(2));
  if (flags.help || (!flags.dir && !positionals.length)) {
    printHelp();
    process.exit(flags.help ? 0 : 2);
  }
  const dir = flags.dir || positionals[0];
  const timeoutRaw = flags['scanner-timeout'] ?? flags['timeout-ms'];
  const report = await scanPreflight({
    dir,
    core: typeof flags.core === 'string' ? flags.core : '',
    coreRepo: typeof flags['core-repo'] === 'string' ? flags['core-repo'] : '',
    maxZips: flags['max-zips'] ? Number(flags['max-zips']) : 0,
    scannerTimeoutMs: timeoutRaw ? Number(timeoutRaw) : 180_000,
  });

  const json = JSON.stringify(report, null, 2);
  if (flags.out) {
    const outPath = path.resolve(flags.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${json}\n`, 'utf8');
    if (flags['stdout-full']) {
      console.log(json);
    } else {
      console.log(JSON.stringify(buildCompactPreflightSummary(report, outPath), null, 2));
    }
    return;
  }
  console.log(json);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.stack : String(err));
    process.exit(1);
  });
}
