# 批量可玩性测试结果 Schema 与驱动指令参考

## 1. 单游戏结果 JSON Schema

每款游戏完成测试后立即落盘为独立 JSON（如 `game_<index>.json`），全部完成后汇总为 `summary.json`；所有临时结果与截图均保存在忽略目录或 scratch 目录，严禁提交到任何仓库。

```json
{
  "index": 1,
  "filename": "example-game.zip",
  "game_id": "uuid-or-null-if-import-failed",
  "title": "Example Game",
  "platform": "kirikiri",
  "core_id": "kirikiri2",
  "tested_by": "tester-1",
  "tested_at": "2026-01-01T00:00:00Z",
  "pfb_purpose": "play",
  "import_status": "ok",
  "import_error": null,
  "overall_status": "pass",
  "boot_screen": {
    "status": "pass",
    "boot_ms": 4200,
    "canvas_resolution": "1280x720",
    "reaches_title": true,
    "reaches_ingame": true,
    "notes": "顺利进入标题界面并开启新游戏。"
  },
  "fps": {
    "scene": "in_game_active",
    "avg_fps": 59.8,
    "min_fps": 56.0,
    "max_fps": 60.2,
    "frame_time_ms": { "avg": 16.72, "p50": 16.67, "p95": 17.4, "max": 22.1 },
    "hitches": { "gt33ms": 0, "gt50ms": 0, "gt100ms": 0, "gt250ms": 0 },
    "window_ms": 2500,
    "frames": 150,
    "gpu_mode": "egl",
    "hardware_accelerated": true,
    "is_swiftshader": false,
    "webgl_vendor": "Google Inc. (Intel)",
    "webgl_renderer": "ANGLE (...)",
    "title_avg_fps": 60.0
  },
  "boot_probe": {
    "maxLongTaskMs": 142.3,
    "totalLongTaskMs": 310.5,
    "countOver200ms": 0,
    "countOver500ms": 0,
    "toolbarClicksOk": 2,
    "toolbarClicksTotal": 2,
    "toolbarMedianMs": 42.0,
    "toolbarMaxMs": 55.0,
    "starvationWarning": false
  },
  "stress_click": {
    "clicksSent": 25,
    "fps": { "avg": 58.4, "min": 49.0, "p50": 16.7, "p95": 19.2, "maxFrameMs": 38.4, "hitchesOver50ms": 0 },
    "blackSceneStuckTextbox": false,
    "frozenUnresponsive": false
  },
  "visual_audit": {
    "isAllBlack": false,
    "isAllWhite": false,
    "isLowVariance": false,
    "blackSceneLitBottom": false,
    "uniformBoxCandidates": [],
    "edgeClipHints": [],
    "warnings": []
  },
  "audio_health": {
    "contextState": "running",
    "totalStarts": 42,
    "pastDueStarts": 0,
    "suspendedCount": 0,
    "decodeErrors": 0,
    "audioWarning": false,
    "notes": "注：使用流式音频节点（AudioWorklet/ScriptProcessor，如 BGI ethornell）的核心正常运行时 totalStarts 合法为 0。"
  },
  "patch_mount": {
    "status": "pass",
    "has_patches": true,
    "patch_types_detected": ["patch_xp3"],
    "retrom_launch_schemes": [],
    "active_overlay_files_count": 0,
    "observed_language": "zh-CN",
    "expected_language": "zh-CN",
    "mounted_and_effective": true,
    "notes": "补丁归档正常挂载，标题、界面与对话均显示简体中文。"
  },
  "text_render": {
    "status": "pass",
    "script_languages": ["zh-CN"],
    "tofu_or_missing_glyphs": false,
    "mojibake_or_encoding_error": false,
    "overlap_or_clipping": false,
    "sample_visible_text": "「……早上好。」",
    "notes": "中文字形与标点清晰，无缺字、乱码或越界裁剪。"
  },
  "save_load": {
    "status": "pass",
    "save_semantics": "GAME_SAVE",
    "save_method": "in_game_menu_slot_1",
    "host_save_sync_triggered": true,
    "in_session_load_restored": true,
    "cross_reload_restored": true,
    "reload_mechanism": "server_save_new_run",
    "scene_before_save": "序章教室，台词：「……早上好。」",
    "scene_after_advance": "推进 5 句后切换至走廊场景",
    "scene_after_load": "精准恢复至序章教室与原台词",
    "notes": "游戏内存档触发平台同步，新建 Run 读档后画面与台词完全一致。"
  },
  "errors": {
    "severity": "none",
    "console_error_count": 0,
    "console_warning_count": 0,
    "gpu_validation_warning_count": 0,
    "page_error_count": 0,
    "http_error_count": 0,
    "request_failed_count": 0,
    "console_errors": [],
    "console_warnings": [],
    "gpu_validation_warnings": [],
    "page_errors": [],
    "http_errors": [],
    "failed_requests": [],
    "dialogs": [],
    "engine_exceptions": [],
    "missing_plugins_or_assets": [],
    "font_warnings": [],
    "console_triage": [
      {
        "level": "warn",
        "pattern": "WebGL: INVALID_VALUE: ...",
        "count": 2,
        "impact": "none",
        "source": "core WebGL texture upload path (RenderManager_ogl.cpp)",
        "action": "mitigate_generic",
        "notes": "对画面无明显影响，但可在核心侧通用规避以避免控制台噪声。"
      }
    ]
  },
  "screenshots": {
    "contact_sheet": "/abs/path/contact_sheet.webp",
    "boot": "/abs/path/01_boot.webp",
    "dialogue": "/abs/path/02_dialogue.webp",
    "before_save": "/abs/path/03_before_save.webp",
    "after_advance": "/abs/path/04_after_advance.webp",
    "after_load": "/abs/path/05_after_load.webp"
  }
}
```

## 2. 状态枚举约定

- **`overall_status`**：
  - `pass`：`boot_screen=pass`、`text_render=pass`、`save_load=pass`、`patch_mount ∈ {pass, n/a}`，且 `errors.severity ∈ {none, minor}`。
  - `partial`：可进入游玩，但存在非致命缺陷（如外挂 Hook DLL 补丁未生效而以原版语言运行、轻微排版/视觉瑕疵、仅会话内读档成功但平台同步未触发、帧率异常偏低等）。
  - `fail`：无法启动（崩溃、黑屏、卡死、脚本异常）、文本不可读/严重乱码，或存读档彻底失败/损坏。
  - `blocked`：PFB 导入/规范化阶段即失败，未能进入运行环节。
- **单项检查 `status`**：`pass` | `partial` | `fail` | `n/a` | `blocked`。
- **`errors.severity`**：`none` | `minor`（无感告警） | `major`（影响画面/功能的可见报错） | `fatal`（崩溃/阻断启动）。
- **`errors.console_triage[]` 字段约定**：
  - `level`：`error` | `warn` | `pageerror` | `dialog`
  - `impact`：`blocking`（阻断启动/推进） | `degraded`（影响画面、功能、音频或存档） | `none`（无实际可玩性影响）
  - `source`：明确触发源头（如核心源码模块、runtime/宿主封装、缺失可选插件、上游游戏脚本自身提示或浏览器/驱动层告警）
  - `action`：`fix_generic`（有影响 → 必须通用修复） | `mitigate_generic`（无影响但可在平台/核心侧通用规避 → 通用规避） | `accept_benign`（无影响且无法通用规避 → 留档来源，不强行绕过）

## 3. `playtest_ctl.mjs act` 支持的交互步骤（`--steps`）

| `op` | 参数示例 | 说明 |
|---|---|---|
| `click` / `dblclick` | `{"op":"click","x":0.5,"y":0.7}` | 左键/双击画布归一化坐标 `(0..1, 0..1)`（加 `"px":true` 表示视口像素坐标） |
| `rclick` | `{"op":"rclick","x":0.5,"y":0.5}` | 右键画布（常用于唤出系统/存读档菜单或取消子菜单） |
| `move` | `{"op":"move","x":0.5,"y":0.95}` | 移动指针（唤出自动隐藏的底部/侧边 HUD 工具栏） |
| `key` | `{"op":"key","key":"Enter","repeat":3,"intervalMs":400,"focusCanvas":true}` | 聚焦画布后按键（支持 `holdMs` 长按；设 `"focusCanvas":false` 时不抢占当前 DOM `<input>` 焦点） |
| `type` | `{"op":"type","text":"主角","selector":"input","clear":false,"submit":true}` | 向当前聚焦或指定 `selector` 的 DOM `<input>`/`<textarea>` 输入文本（不调用 `focusCanvas`，支持中文与 `submit` 回车确认） |
| `advance` | `{"op":"advance","count":5,"intervalMs":450,"mode":"click"}` | 连续推进对话（`mode`: `"click"` \| `"enter"` \| `"space"`） |
| `wait` | `{"op":"wait","ms":2000}` | 等待指定毫秒 |
| `shot` | `{"op":"shot","name":"02_dialogue","fullPage":false}` | 截画布 PNG → 转质量 90 WebP（`preferred_path`）+ 亮度/黑屏检测 |
| `fps` | `{"op":"fps","durationMs":2500}` | 在游戏 iframe 内采样真实 `rAF` 帧率（`avg`/`min`/`max`、帧耗时、GPU 渲染器） |
| `dialog_mode` | `{"op":"dialog_mode","mode":"accept"}` | 设置原生 `alert`/`confirm` 处理策略（`"accept"` \| `"dismiss"`） |
| `sync_save` | `{"op":"sync_save"}` | 唤出 Retrom 顶部工具栏并点击 `同步存档` / `创建存档` |
| `restore_preview` | `{"op":"restore_preview"}` | `review` 模式下点击 `恢复预览存档` 并等待核心全新重启 |
| `reload_save` | `{"op":"reload_save"}` | `play` 模式下以最新服务端存档新建 Run 并重新启动验证跨重载恢复 |
| `state` | `{"op":"state"}` | 导出当前 Retrom UI、iframe/canvas 信息、LongTask/Audio 健康与诊断日志 |
| `visual_audit` | `{"op":"visual_audit","maxWidth":320,"shotName":"02_audit"}` | 执行 Probe D 视觉不变量巡检（黑/白/低方差、上黑下亮、重复空白选项框、0–1px 边缘裁剪） |
| `stress_click` | `{"op":"stress_click","count":25,"intervalMs":180,"menuToggle":true}` | 执行 Probe B 高频连点压测与 `rAF` 帧率/黑屏卡死/无响应检测 |
| `boot_probe` | `{"op":"boot_probe"}` | 执行 Probe A 实时事件循环、工具栏响应延迟与 LongTask 汇总 |

## 4. 主动探针 CLI 指令速查

| 命令 | 示例参数 | 用途 |
|---|---|---|
| `preflight_scan.mjs` | `--dir <zips> [--core <id>] [--core-repo <path>] [--out report.json] [--scanner-timeout 180000]` | Probe E：零解压读取 ZIP CD，生成特性覆盖矩阵、0 覆盖盲区并联动核心静态扫描器（带 `--out` 时 stdout 仅输出精简摘要） |
| `playtest_ctl.mjs boot-probe` | `--session <f> [--game-id <id>] [--probe-interval 800]` | Probe A：装载期主线程 LongTask 饿死与顶部 `调试信息` 按钮响应延迟检测 |
| `playtest_ctl.mjs stress-click` | `--session <f> --count 25 --interval 180 [--menu-toggle]` | Probe B：高频连点压测、`rAF` 帧率/卡顿帧、`blackSceneStuckTextbox` 与无响应检测 |
| `playtest_ctl.mjs visual-audit` | `--session <f> [--max-width 320] [--shot-name <label>]` | Probe D：Canvas 2D / compositor 视觉不变量巡检与保守 `warnings[]` 输出 |
| `playtest_ctl.mjs health` / `logs` | `--session <f> [--compact] [--out <json>]` | Probe C：输出 GPU/SwiftShader 身份、`gpuValidationWarnings`、`longTasks` 与 `audioHealth` |
| `playtest_ctl.mjs contact-sheet` | `--session <f> --shots "01_boot:a.webp,..." --out sheet.webp` | 零外部依赖合成 1600×900 2×2 带标签 WebP 拼图，供 L1 视觉初审 |
| `playtest_ctl.mjs run-recipe` | `--session <f> --game-id <id> --out-dir <dir> --recipe '<json\|file>'` | 单调用复合配方：执行 `open`/`boot-probe` + `steps` + `stress-click` + `visual-audit` + `health` + `contact_sheet.webp`，stdout 输出精简摘要 |
| `batch_sweep.mjs` | `--manifest <json> --base-url <url> --user <u> --pass <p> --out-dir <dir> [--raw-dir <zips>]` | L0 零 Token 全自动批量普查，输出 `<out-dir>/triage.json`（`CLEAN`/`WARN_NEEDS_REVIEW`/`FAIL`）与每款 `contact_sheet.webp` |

## 5. `triage.json`（L0 `batch_sweep.mjs` 产出）分级契约

- **`CLEAN`**：正常启动、0 `pageErrors`、0 `consoleErrors`、0 `gpuWarnings`、0 `audioWarning`、0 `visualAudit` 告警且未触发启动饿死或连点卡死；L1 只需用 `MediaResolution: "medium"` 快速扫一眼 `contact_sheet.webp` 并补测存读档即可。
- **`WARN_NEEDS_REVIEW`**：可启动但存在非致命告警（如 `boot_starvation`、`audio_warning`、`console_errors`、`gpu_warnings`、`low_stress_fps`、`visual:empty_choice_box_candidate` 等）；L1 需放大对应原始 `.webp` 与 `detail.json` 复核。
- **`FAIL`**：启动失败/超时、出现 `page_errors`、全黑/全白/`black_scene_lit_bottom` 或连点黑屏/无响应；直接纳入 Phase 3 根因归类。
