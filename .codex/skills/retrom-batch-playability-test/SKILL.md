---
name: retrom-batch-playability-test
description: 当需要在 Retrom PFB 中对一批游戏执行大规模可玩性验证（校验实际可玩性而非逐像素对比原版 Wine 实机），并在全量扫描后统一归类导入与运行故障、实施引擎/runtime 级通用修复与回归复验时使用；提供跨核心可复用的 GPU Playwright 会话守护与 CLI 驱动脚本，覆盖启动画面、真实帧率、补丁挂载、文字渲染、存读档位置恢复与错误日志六维验收。不用于同场景逐帧对照原版 Windows 程序的还原度排查（见 retrom-live-play-compare）、首次核心接入编排（见 retrom-core-integration）或生产导入/发布部署（见 retrom-production-game-import / retrom-production-deploy）。
---

# Retrom 批量游戏可玩性测试与通用修复闭环

本 skill 面向**批量游戏集合的平台内可玩性验收**（适用于 KiriKiri、BGI、Ren'Py、WOLF、Artemis、CatSystem2、ShiinaRio、Softpal、TyranoScript、RPG Maker 等全部 Retrom 浏览器核心），检验游戏在 Retrom PFB 中是否能顺利导入、稳定启动、流畅渲染、正确加载补丁、正常呈现文字以及完成跨重载存读档恢复，并将全量测试暴露出的问题统一归因并沉淀为通用修复。

与 [retrom-live-play-compare](../retrom-live-play-compare/SKILL.md) 的边界区分：
- **`retrom-live-play-compare`**：单款/少数游戏在浏览器核心与**未修改的原版 Wine 实机**之间做同场景/同帧画面还原度比对。
- **`retrom-batch-playability-test`（本 skill）**：对几十上百款游戏在 **Retrom PFB 全链路**（导入规范化 → 平台运行 → 补丁覆盖层 → 服务端/预览存读档）中做标准化六维可玩性普查、并发实测与统一归类修复。

## 核心工作流（四阶段闭环，测试期严禁边测边改）

```text
Phase 1: 隔离 PFB 建环与批量导入（完整记录导入/规范化失败，不中断批次）
→ Phase 2: GPU Playwright 并发六维可玩性普查（只采集证据与归档 JSON/WebP，不穿插零散改码）
→ Phase 3: 导入失败 + 运行故障统一根因归类（按仓库划分：可通用修复 vs 明确不支持）
→ Phase 4: 分仓实施通用修复 → PFB 重启与定向重导 → 目标回归复验与汇总交付
```

- **测试期与修复期严格解耦**：Phase 2 普查期间只做客观测试与证据留存（JSON + WebP 截图 + 日志），**严禁测到一款坏游戏就中断去改代码、重建重跑**；只有完成全量普查并在 Phase 3 汇总归类后，才能识别跨游戏的共同根因（避免重复踩坑与碎片化补丁）。
- **严禁按游戏特例硬编码**：Phase 4 所有修复必须遵循引擎与格式通用性，严禁按游戏标题、目录名、文件名或内容摘要写白名单；涉及补丁覆盖层时遵循 [retrom-patch-overlay](../retrom-patch-overlay/SKILL.md) 与 [retrom-package-storage](../retrom-package-storage/SKILL.md)。
- **原始素材只读与临时文件隔离**：原始游戏包目录仅只读挂载或扫描，绝不修改或移动；所有测试结果 JSON、截图与会话文件均放入忽略目录或临时 scratch 目录，不进入任何 Git 仓库。

---

## Phase 1：隔离 PFB 建环与批量导入

1. 按 [retrom-pfb-workflow](../retrom-pfb-workflow/SKILL.md) 创建命名 PFB worktree（包含 `retrom`、`retrom-runtime` 与目标核心仓库），导入已校验的 Provider 基础包并启动开发容器，确认稳定 URL `http://<pfb-id>.localhost:3000` 健康可用。
2. **只读预扫描原始包元数据**（可选但强烈推荐）：在导入或普查前扫描压缩包目录结构（如多 `.exe`、补丁归档、`.retrom/launches/`、Hook DLL、加密/特殊头、预置存档目录等），生成 `patch_hints.json`，帮助测试者准确识别每款游戏应核验的补丁与语言。
3. **批量导入并允许单项失败**：通过 Retrom 服务器来源扫描批量导入全部目标游戏；遇到 `CONTENT_NORMALIZATION_FAILED` 等失败项时完整记录错误码与原因，继续导入其余游戏。
4. **优先审批为 `published`**：将可审批的游戏批量发布为 `published`（启用 `purpose=play` 真玩家路径与 `/api/v1/saves` 服务端持久化存读档），无法审批的留在 `pending_review`（仍可通过 `purpose=review` 试玩与本地预览恢复验证）。产出包含 `game_id`、`filename`、`status`、`import_status`、`import_error` 与凭据的 `pfb_games_manifest.json`。

---

## Phase 2：标准化六维可玩性普查

### 1. 可复用跨核心 Playwright 驱动脚本

本 skill 提供基于 [retrom-playwright-browser](../retrom-playwright-browser/SKILL.md)（自动启用宿主机 GPU `ANGLE/EGL` 硬解，无 GPU 时无缝回退 SwiftShader）的通用脚本：
- [scripts/playtest_session.mjs](./scripts/playtest_session.mjs)：单 Worker 持久热浏览器会话守护进程（绑定独立 `127.0.0.1:0` 随机端口与 `--session` 文件，多 Worker 并发安全；内置同源静态 JSON 辅助页 `apiPage` 解决 Node 侧 `*.localhost` DNS 解析问题并自动携带 `X-Retrom-Csrf` 与共享登录 Cookie；自动按 `game.status` 切换 `play` / `review`）。
- [scripts/playtest_ctl.mjs](./scripts/playtest_ctl.mjs)：轻量 CLI 客户端（`health` / `info` / `set-launch` / `open` / `act` / `fps` / `shot` / `sync-save` / `restore-preview` / `reload-save` / `state` / `close` / `shutdown`）与单次独立模式 `oneshot`。

```bash
SCRIPTS="<retrom-project>/.codex/skills/retrom-batch-playability-test/scripts"
SESS="/tmp/retrom_w1.json"   # 并发测试时每个 Worker 使用独立 session 文件

# 1. 启动 Worker 常驻会话（每个 Worker 启动一次并复用整批游戏）
node "$SCRIPTS/playtest_session.mjs" \
  --session "$SESS" \
  --base-url "http://<pfb-id>.localhost:3000" \
  --user "<admin-user>" \
  --pass "<admin-pass>" \
  --gpu auto

# 2. 查看游戏配置、启动方案（.retrom/launches）与存档状态
node "$SCRIPTS/playtest_ctl.mjs" info --session "$SESS" --game-id "$GAME_ID"

# 3. 启动游戏、截首帧 WebP、测初始帧率（自动识别 published->play / pending_review->review）
node "$SCRIPTS/playtest_ctl.mjs" open --session "$SESS" \
  --game-id "$GAME_ID" --out-dir "$SHOTS_DIR" --boot-timeout 45000 --settle 3000 --fps-ms 2000

# 4. 视觉定位按钮后发送交互、采集实玩帧率与对话截图
node "$SCRIPTS/playtest_ctl.mjs" act --session "$SESS" --steps '[
  {"op":"click","x":0.50,"y":0.72},
  {"op":"wait","ms":2500},
  {"op":"advance","count":4,"intervalMs":500,"mode":"click"},
  {"op":"fps","durationMs":2500},
  {"op":"shot","name":"02_dialogue"}
]'

# 5. 游戏内存盘后同步并跨重载恢复验证
node "$SCRIPTS/playtest_ctl.mjs" sync-save --session "$SESS"
node "$SCRIPTS/playtest_ctl.mjs" reload-save --session "$SESS"      # published (play) 模式
# 或 review 模式：node "$SCRIPTS/playtest_ctl.mjs" restore-preview --session "$SESS"

# 6. 单款结束释放 WASM 与临时 Run；整批结束务必关闭浏览器
node "$SCRIPTS/playtest_ctl.mjs" close --session "$SESS"
node "$SCRIPTS/playtest_ctl.mjs" shutdown --session "$SESS"
```

- **视觉检查截图压缩**：脚本自动将捕获的画布 PNG 转为质量 90 WebP 并输出 `preferred_path`（以及亮度均值/方差黑屏判定）；视觉检查时**只读取 `preferred_path`（`.webp`）**，避免大体积原 PNG 污染模型上下文。
- **并发切分建议**：多 Worker 并发时按索引均分游戏切片，每 Worker 独占一个 `--session` 文件与独立输出目录，结束后全部 `shutdown` 防止残留 Chromium 进程。

### 2. 每款游戏六项必检维度

结果字段与状态枚举详见 [references/result-schema.md](./references/result-schema.md)。每款导入成功的游戏必须通过视觉检查截图逐项确认以下六维：

1. **启动与进入游玩（`boot_screen`）**：
   - 检查能否正常通过加载界面进入标题画面并开启新游戏进入实际剧情/游玩画面；核实无黑屏/白屏死锁、无 `.player-failure` 报错、无未捕获异常或弹窗卡死。
2. **运行帧率与交互流畅度（`fps`）**：
   - **严禁只在静止标题页采样**：须在**活跃交互场景**（连续对话推进、转场/动画、或快进/Ctrl-skip 期间）调用 `fps`（建议采样 `2500ms`），记录 `avg_fps`、`min_fps`、`max_fps`、`frame_time_ms`（`avg`/`p50`/`p95`/`max`）、卡顿帧计数 `hitches`（`>33ms`/`>50ms`/`>100ms`/`>250ms`），以及 `gpu_mode`、`hardware_accelerated` 和 `webgl_renderer`（确认真硬件加速生效；并发满载核显时注明并发上下文）。若静止画面满 60 FPS 但交互/对话推进期频繁出现长帧卡顿，必须记为性能缺陷纳入排查。
3. **补丁挂载与启动方案（`patch_mount`）**：
   - 核对 `info` 返回的 `launches`（`.retrom/launches/*.json`）、包内静态补丁归档与实际画面语言/内容是否一致。
   - 若存在多套启动方案，检查默认/已选方案是否正确生效；若补丁依赖原生 Windows Hook DLL / 加壳 EXE 而在 WASM 中未生效（回退为原版语言），如实标记并在备注中说明补丁容器类型，不与引擎缺陷混淆。
4. **文字渲染（`text_render`）**：
   - 进入实际对话与菜单界面，逐图检查中日英文字符、角色名、标点与注音（ruby），确认无豆腐块（`□`）、无编码乱码（Shift-JIS/GBK 错配）、无缺字、无严重重叠或越界裁剪。
5. **存读档位置恢复（`save_load`）**：
   - 在特征明确的台词/场景处截 `before_save.webp` → 触发游戏内存档（`GAME_SAVE` 核心）或平台创建存档（`STATE` 核心）→ 调用 `sync-save` 确认平台同步生效 → 推进若干句至明显不同的画面截 `after_advance.webp` → 执行 `reload-save`（`play` 模式新建 Run）或 `restore-preview`（`review` 模式本地全新重启）→ 读档并截 `after_load.webp`，**视觉核对恢复后的画面与台词位置与 `before_save.webp` 完全一致**。
   - 若平台同步未触发但会话内读档成功，须同时验证并如实区分 `in_session_load_restored` 与 `cross_reload_restored`。
6. **控制台 `error`/`warn`、运行日志与视觉证据（`errors` + `screenshots`）**：
   - 必须同时审阅**宿主页面与游戏 iframe** 产生的全部 `console.error`、`console.warn`（脚本自动在 `consoleErrorsSummary` / `consoleWarningsSummary` 中去重统计并附带 `location` 源码位置）、`pageerror`、HTTP ≥ 400、请求失败、原生弹窗（`alert`/`confirm`）以及核心引擎报错/告警日志，并关联所有关键节点 `.webp` 截图路径。
   - **严禁对 `console.error` / `console.warn` 视而不见**：普查阶段即完整记录去重后的错误/警告样本与次数，并在 Phase 3 逐类核实其实际影响与触发源头。

### 3. 跨核心日志与排查提示

- **KiriKiri (`kirikiri2`)**：引擎输出走 `console.debug("[kirikiri2] ...")`（脚本默认捕获）；`runtime.moduleInfo` 自动暴露 `_startupXp3Path`、`_resourceOverlayFiles` 与 `bookmarkReady`。
- **BGI (`ethornell`) / WOLF (`wolf_web`) / CatSystem2 / ShiinaRio / Softpal / Artemis / Ren'Py / RPG Maker / TyranoScript**：按需通过 `--log-prefix "<tag1>,<tag2>"` 或 `--log-all` 捕获引擎专用日志；对跨源隔离 iframe（如 RPG Maker MV/MZ、TyranoScript），驱动脚本自动通过 `page.frames()` 定位游戏子帧测量帧率与截取画布。

---

## Phase 3：导入失败、运行故障与 Console `error`/`warn` 统一归类

全量普查结束后，将 **Phase 1 导入失败**、**Phase 2 运行/补丁/渲染/性能/存读档故障** 以及 **全部去重后的 `console.error` / `console.warn` / `pageerror` / 游戏内 `[alert]`** 合并做一次性根因分析（只读检查源码与原始包），按归属仓库与可行性分为三类处置策略：

1. **有实际影响的缺陷 → 必须通用修复（按归属仓库分组）**：
   - **`retrom-runtime`**：归档解密/规范化过滤器、多启动器/覆盖层提取（`.retrom/patches/` + `.retrom/launches/`）、引擎模式/入口识别、编码或元数据探测。
   - **游戏核心仓库**（如 `kirikiroid2-web`、`ethornell-rs`、`wolf-web` 等）：缺失的通用引擎插件/API、脚本解析器缺陷、渲染混合/UV 采样缺陷、主线程字体/I/O 卡顿、存档写入观察与合并钩子。
   - **`retrom`**：宿主导入/运行/存档协议或审核界面问题。
2. **无实际可玩性影响的 `console.error` / `console.warn` / 弹窗 → 须理清触发源头并分层处置**：
   - 必须逐项查明触发源头（核心引擎、WebGL/浏览器 API、runtime/宿主封装、缺失可选插件或上游游戏脚本自身逻辑），写入 `errors.console_triage`：
   - **可在平台/核心侧通用规避的**（如补齐离线安全插件桩、修正可避免的 WebGL 参数/资源告警、消除宿主或核心冗余噪声）：纳入 Phase 4 实施**通用规避**，严禁写单游戏特例静默屏蔽；
   - **无法通用规避的**（如上游游戏脚本固有提示、宿主无法干预的浏览器环境提示）：在归类结论中写清源头与无影响依据，不做强行绕过。
3. **明确不支持（须给出可复核技术依据）**：
   - 例如强虚拟化加壳（VMProtect/自定义原生加密 Hook DLL 且无静态资源来源）、不可逆哈希抹除文件名且无开放算法的私有改版封装等。明确归档为不支持边界，严禁尝试绕过保护或执行原生二进制。

---

## Phase 4：通用修复、定向回归与汇总交付

1. **分仓小步提交通用修复**：在对应 PFB worktree 内按逻辑增量修复并补齐单元测试（遵循根仓库增量提交规范）；核心有源码改动时显式重新构建对应 WASM/产物。
2. **更新 PFB 并定向重导**：重启 PFB 容器加载新 runtime/核心产物；对因 runtime 规范化/补丁识别变更而受影响的游戏执行定向删除重导并重新发布，未受影响的游戏无需全量重导。
3. **目标回归复验**：使用同一套 `playtest_ctl.mjs` 对**全部此前失败/部分通过的游戏**逐一复测（以及抽检已通过样本确认无回归），仍按六维标准验证并更新结果 JSON 与 WebP 截图；若修复引出可静态扫描的同类隐患，按 [retrom-issue-fix-sop](../retrom-issue-fix-sop/SKILL.md) 补齐静态扫描与批量回扫。
4. **交付最终汇总报告**：报告须包含：
   - 总体通过率前后对比（导入成功数 / 完整通过 / 部分通过 / 失败 / 明确不支持）；
   - 按游戏列出的六维结果与真实运行帧率（`avg`/`min`/`max` FPS、卡顿帧统计与 GPU 渲染器）；
   - `console.error` / `console.warn` 归类处置清单（有影响已通用修复项、无影响已通用规避项、以及无影响且无法通用规避的已查明源头项）；
   - 已落地的通用修复清单（按仓库与 commit 归组）及对应回归证据；
   - 明确不支持项清单与客观技术原因；
   - 确认所有 Playwright 浏览器进程已关闭、原始游戏目录未改动且工作树状态清晰。
