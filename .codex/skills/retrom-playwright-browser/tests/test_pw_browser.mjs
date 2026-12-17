import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  normalizeGpuMode,
  resolveGpuPlan,
  buildChromiumArgs,
  parseViewport,
  findCachedChromium,
  resolvePlaywrightPath,
} from '../scripts/pw_browser.mjs';

test('normalizeGpuMode maps aliases and rejects invalid modes', () => {
  assert.equal(normalizeGpuMode('auto'), 'auto');
  assert.equal(normalizeGpuMode('EGL'), 'egl');
  assert.equal(normalizeGpuMode('vulkan'), 'vulkan');
  assert.equal(normalizeGpuMode('none'), 'swiftshader');
  assert.equal(normalizeGpuMode('swiftshader'), 'swiftshader');
  assert.throws(() => normalizeGpuMode('cuda'), /Invalid gpu mode/);
});

test('resolveGpuPlan selects egl->swiftshader when DRI is available in auto mode', () => {
  const plan = resolveGpuPlan('auto', { dri: { available: true, device: '/dev/dri/renderD128' } });
  assert.deepEqual(plan.candidates, ['egl', 'swiftshader']);
  assert.equal(plan.strict, false);
});

test('resolveGpuPlan falls back to swiftshader when DRI is unavailable in auto mode', () => {
  const plan = resolveGpuPlan('auto', { dri: { available: false, device: '/dev/dri/renderD128' } });
  assert.deepEqual(plan.candidates, ['swiftshader']);
  assert.equal(plan.strict, false);
});

test('resolveGpuPlan keeps explicit egl/vulkan strict unless allowFallback is true', () => {
  const strictPlan = resolveGpuPlan('egl', { dri: { available: true, device: '/dev/dri/renderD128' } });
  assert.deepEqual(strictPlan.candidates, ['egl']);
  assert.equal(strictPlan.strict, true);

  const fallbackPlan = resolveGpuPlan('vulkan', {
    dri: { available: true, device: '/dev/dri/renderD128' },
    allowFallback: true,
  });
  assert.deepEqual(fallbackPlan.candidates, ['vulkan', 'swiftshader']);
  assert.equal(fallbackPlan.strict, false);
});

test('buildChromiumArgs emits expected GPU flags and respects noSandbox + extraArgs', () => {
  const eglArgs = buildChromiumArgs('egl');
  assert.ok(eglArgs.includes('--ignore-gpu-blocklist'));
  assert.ok(eglArgs.includes('--use-gl=angle'));
  assert.ok(eglArgs.includes('--use-angle=gl-egl'));
  assert.ok(!eglArgs.includes('--no-sandbox'));

  const vkArgs = buildChromiumArgs('vulkan', { noSandbox: true, extraArgs: ['--mute-audio'] });
  assert.ok(vkArgs.includes('--use-angle=vulkan'));
  assert.ok(vkArgs.includes('--enable-features=Vulkan'));
  assert.ok(vkArgs.includes('--no-sandbox'));
  assert.ok(vkArgs.includes('--mute-audio'));

  const swArgs = buildChromiumArgs('none');
  assert.ok(swArgs.includes('--use-angle=swiftshader'));
  assert.ok(swArgs.includes('--enable-unsafe-swiftshader'));
});

test('parseViewport validates dimensions', () => {
  assert.deepEqual(parseViewport('1024x768'), { width: 1024, height: 768 });
  assert.throws(() => parseViewport('bad'), /Invalid viewport/);
  assert.throws(() => parseViewport('50x50'), /out of supported range/);
});

test('findCachedChromium picks highest revision across chrome-linux and chrome-linux64', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-cache-test-'));
  try {
    const oldBin = path.join(tmp, 'chromium-1194', 'chrome-linux', 'chrome');
    const newBin = path.join(tmp, 'chromium-1223', 'chrome-linux64', 'chrome');
    fs.mkdirSync(path.dirname(oldBin), { recursive: true });
    fs.mkdirSync(path.dirname(newBin), { recursive: true });
    fs.writeFileSync(oldBin, '');
    fs.writeFileSync(newBin, '');
    assert.equal(findCachedChromium(tmp), newBin);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolvePlaywrightPath discovers workspace playwright-core automatically', () => {
  const resolved = resolvePlaywrightPath();
  assert.ok(fs.existsSync(path.join(resolved, 'package.json')));
});
