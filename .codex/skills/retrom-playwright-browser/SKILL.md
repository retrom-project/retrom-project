---
name: retrom-playwright-browser
description: 在使用 Playwright 驱动无头 Chromium 执行浏览器验收、WebGL 游戏核心运行、真实 GPU FPS 测量、页面截图或并发多 Agent 浏览器测试时使用；提供零额外依赖的 ESM 库与 CLI，优先自动启用宿主机 GPU（ANGLE EGL/Vulkan）硬件加速并在无 GPU/CI 环境无缝回退 SwiftShader，避免多 Agent 并发软解拉满 CPU。不用于 Wine 原生 Windows 程序运行或纯静态代码分析。
---

# Retrom Playwright Browser（GPU 硬件加速驱动）

面向所有需要 Playwright + Chromium 的场景（核心验收、WebGL/Canvas 渲染调试、FPS 性能统计、页面截图与多 Agent 并发测试），提供统一且独立的浏览器启动库与 CLI：[scripts/pw_browser.mjs](./scripts/pw_browser.mjs)。

核心原则：

1. **有 GPU 优先硬解，无 GPU 自动兜底**：宿主机 `/dev/dri/renderD128` 可读写时默认走 `--use-gl=angle --use-angle=gl-egl`（Mesa 硬件 OpenGL ES），避免多 Agent 并发使用 SwiftShader 软光栅拉满宿主机 CPU；无 DRI 设备或显式 `--gpu none` / `RETROM_PW_GPU=none` 时无缝回退 SwiftShader。
2. **启动即验真，防止静默退回软解**：默认探测 `WEBGL_debug_renderer_info`，明确报告当前实际渲染器与 `hardwareAccelerated` 状态；严格模式（`--gpu egl` / `--gpu vulkan`）下若未启用真硬件渲染则显式报错。
3. **不侵入业务脚本**：暴露标准 Playwright `Browser` 对象与轻量观测辅助函数，复杂交互脚本只需替换 `chromium.launch(...)` 即可获得硬件渲染、自动清理与并发安全，保留 100% Playwright 原生 API。

## 1. 作为可复用 ESM 库使用（推荐用于核心验收、复杂交互与游戏步进）

无需安装额外依赖，脚本自动发现工作区已有的 `playwright` / `playwright-core` 与 Chromium 二进制：

```js
import {
  launchBrowser,
  attachTelemetry,
  measureFps,
  captureTarget,
} from '/home/sen/work/retrom-project/.codex/skills/retrom-playwright-browser/scripts/pw_browser.mjs';

const session = await launchBrowser({ gpu: 'auto' }); // 'auto' | 'egl' | 'vulkan' | 'none'
try {
  const context = await session.browser.newContext({ viewport: { width: 1280, height: 720 } });
  const page = await context.newPage();
  const telemetry = attachTelemetry(page);

  await page.goto('http://127.0.0.1:4110/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);

  const fps = await measureFps(page, 2000);
  const shot = await captureTarget(page, '/tmp/frame.png', { selector: 'canvas' });
  console.log({
    gpuMode: session.gpuMode,
    renderer: session.webgl?.renderer,
    fps,
    shot,
    telemetry: telemetry.getSummary(),
  });
} finally {
  await session.close();
}
```

### 导出 API 一览

| 导出函数 | 用途 |
|---|---|
| `launchBrowser(options)` | 自动探测 GPU 并启动 Chromium，返回 `{ browser, gpuMode, hardwareAccelerated, webgl, executablePath, args, close }`；自动注册 `SIGINT`/`SIGTERM` 回收防止残留僵尸进程。 |
| `attachTelemetry(page)` | 采集 `consoleErrors`、`consoleWarnings`、`pageErrors`、`requestFailed`、`httpErrors`，调用 `getSummary()` 汇总。 |
| `measureFps(page, durationMs)` | 统计页面内真实 `requestAnimationFrame` FPS 与 `avg`/`p50`/`p95`/`max` 帧耗时（毫秒）。 |
| `captureTarget(page, outPath, { selector, fullPage })` | 对整页或指定元素（如 `canvas`）做 bounding-box 截图，规避 WebGL `preserveDrawingBuffer: false` 导致的黑图。 |
| `probeWebGL(page)` | 读取当前页面 WebGL/WebGL2 `UNMASKED_RENDERER_WEBGL` 并判定是否软件渲染。 |
| `detectHostDri()` / `resolveGpuPlan()` / `buildChromiumArgs()` | 底层探测与参数拼装函数，供自定义扩展使用。 |

## 2. 作为 CLI 直接运行（适合快速探测、页面检查与软硬解对比）

```bash
PW_CLI=.codex/skills/retrom-playwright-browser/scripts/pw_browser.mjs

# 1) 探测本机 GPU 与 Chromium WebGL 渲染器
node "$PW_CLI" probe
node "$PW_CLI" probe --gpu vulkan
node "$PW_CLI" probe --gpu none

# 2) 打开页面、采集报错、测真实 GPU FPS 并截图（可指定 canvas 选择器）
node "$PW_CLI" inspect \
  --url http://127.0.0.1:4110/ \
  --viewport 1024x768 \
  --wait-ms 3000 \
  --fps-ms 2000 \
  --selector canvas \
  --out /tmp/game.png

# 3) 同页面软解 vs 硬解 A/B 对比（输出 FPS 与 Chrome 进程树 CPU 占用）
node "$PW_CLI" benchmark \
  --url http://127.0.0.1:4110/ \
  --viewport 1024x768 \
  --wait-ms 3000 \
  --duration-ms 3000 \
  --modes egl,swiftshader
```

## 3. 并发与环境约定

- **环境变量覆盖**：
  - `RETROM_PW_GPU=auto|egl|vulkan|none`：全局控制默认 GPU 模式（无 GPU 容器或 CI 可设 `none` 或保持 `auto` 自动回退）。
  - `RETROM_CHROME_EXECUTABLE`：显式指定 Chromium 可执行文件路径。
  - `RETROM_PLAYWRIGHT_PATH`：显式指定 `playwright` / `playwright-core` 模块路径。
- **多 Agent 并发注意**：
  - 每次 `launchBrowser()` 使用隔离上下文与独立信号清理钩子，多个 Agent 可安全并发调用。
  - 在共享核显（如 Intel UHD 730）上，多 Agent 并发走硬解能显著压低 CPU 争抢；若需采集高精度 FPS 性能基准，尽量避开其他重 WebGL/Wine 任务同时满载核显。
- **沙箱与权限**：默认不追加 `--no-sandbox`；仅在受限容器确有需要时显式传 `noSandbox: true` / `--no-sandbox`。
