---
name: retrom-live-play-compare
description: 当需要通过实机游玩对比检验浏览器游戏核心实现的完整性，排查“代码看似已实现但实际画面与原版实机不一致”的问题时使用；提供可复用的 Wine 容器镜像与启停/抓帧/存读档脚本，规范 Windows 游戏同场景与同帧画面比对、深度剧情与分支覆盖、比对期间持续记录问题与快照并在结束后统一归类根因与批量通用修复的闭环。不用于纯静态代码审计、首次核心接入编排（见 retrom-core-integration）或正式发布部署（见 retrom-production-deploy）。
---

# Retrom 实机游玩对比

本 skill 用于将浏览器核心的真实运行表现与**未修改的原版程序实机运行**做深度逐场景/逐帧比对，发现“代码看似已实现、单测也未报错，但实机画面或演出与原版不符”的缺陷，并完成**根因定位 → 通用修复 → 读档复验**的完整闭环。

## 核心工作流（集中记录、统一归类修复，严禁只比对不修复）

标准主流程固定为闭环，除非用户明确指定“只做只读诊断/不改代码”：

```text
用户要求实机对比 → 启动可复用对比环境，完整跑完目标流程与分支（比对期间持续记录问题与存档快照，非阻断不中断）
→ 比对结束后统一归类全部差异并确认根因（区分核心缺陷 vs 原版固有行为、合并同类根因）
→ 对核心实现问题统一执行批量通用修复 → 依据记录的存档/快照集中回到各问题节点实机复验
→ 落实静态扫描补齐、批量游戏回扫与回归测试闭环
```

- **比对期间只记录不频繁中断修复**：实机游玩比对过程中发现画面或行为差异时，**不要发现一个问题就立刻停下改代码、重新构建再重跑**；应现场记录问题清单（触发场景/章节/分支、双端截图与 diff 指标、复现操作步骤、以及该节点前固化的存档/快照标签），继续推进直至完成本轮预定的过场/对话/章节与分支覆盖，再一次性进入统一归类与修复阶段。仅当遇到**完全阻断后续游玩推进**的致命缺陷（如必现崩溃、卡死、无法进入主流程）时，才先解除阻断再继续比对。
- **比对完成后必须统一归类与修复**：不得在列出画面差异清单后直接结束任务；将本轮记录的全部差异按模块与根因统一归类（同一根因往往引发多处表现差异，统一分析可避免碎片化补丁），对明确属于核心实现缺陷的问题集中完成**引擎/格式级通用修复**，严禁按游戏标题、目录名或包摘要写白名单或特例绕过。
- **尊重原版固有行为**：若实机对比（含高帧率抓拍）证明某现象在原版程序中本就如此，在归类结论中记录客观证据并保持对原版的还原，不反向“修坏”核心。
- **衔接后续规范**：批量修复并复验完成后，按 [retrom-issue-fix-sop](../retrom-issue-fix-sop/SKILL.md) 评估并补齐同类缺陷的静态扫描与批量游戏回扫、补齐自动化回归，并按授权规范处理外部 Issue；涉及 PFB 隔离开发时遵循 [retrom-pfb-workflow](../retrom-pfb-workflow/SKILL.md)。

## 1. 可复用 Wine 实机对比环境（容器化、零宿主机污染）

Windows 游戏的原版实机对比统一使用本 skill 自带的 Docker 镜像与脚本，严禁在宿主机直接安装 Wine/字体/改全局注册表，也不得直接修改原始游戏目录：

- 镜像定义：`docker/Dockerfile`（Debian Bookworm + Wine32/Wine64 + Mesa D3D9/OpenGL + Sway/Xwayland/grim 硬件加速与 Xvfb 软件回退 + CJK 字体与按 `LANG` 自动切换代码页的预热前缀模板 + 编译内置 `win_ctrl.exe` + Pillow）。
- 宿主机脚本：`scripts/wine_env.py`（零宿主机第三方依赖，原始游戏目录强制只读挂载 `:ro`，所有可写存档、配置、Wine 前缀与快照隔离保存在 `--state-dir`；默认 `--gpu auto` 在宿主机具备可访问 `/dev/dri/renderD128` 时自动透传本机 GPU 走硬件渲染，不可用时无缝回退软件渲染，也支持 `--gpu dri` / `--gpu none` 显式指定）。

### 常用命令

```bash
SCRIPT="<retrom-project>/.codex/skills/retrom-live-play-compare/scripts/wine_env.py"

# 1. 构建可复用镜像（已存在时自动跳过；修改 Dockerfile 后加 --force 重建）
python3 "$SCRIPT" build

# 2. 启动隔离实机对比会话（--state-dir 放在忽略目录或临时目录，不入 Git）
python3 "$SCRIPT" start \
  --name "<session>" \
  --game-dir "/abs/path/to/game" \
  --state-dir "/abs/path/to/scratch/<session>" \
  --exe "game.exe"

# 3. 检查窗口状态、发送输入、抓取同场景截图或高帧率过渡序列
python3 "$SCRIPT" status --name "<session>"
python3 "$SCRIPT" input --name "<session>" windows
python3 "$SCRIPT" input --name "<session>" click 512 384
python3 "$SCRIPT" input --name "<session>" rclick 512 384
python3 "$SCRIPT" input --name "<session>" key 13
python3 "$SCRIPT" capture --name "<session>" --out "/abs/path/to/scratch/wine_scene1.png"
python3 "$SCRIPT" burst --name "<session>" --out-dir "/abs/path/to/scratch/burst" --duration 3.0 --hz 60

# 4. 存档快照与快速恢复（覆盖多分支 & 修复后直达问题节点复验）
python3 "$SCRIPT" save-snapshot --name "<session>" --label "before-choice-1" --force
python3 "$SCRIPT" restore-snapshot --name "<session>" --label "before-choice-1"
python3 "$SCRIPT" launch --name "<session>" --exe "game.exe" --restart

# 5. 像素级差异指标与放大差异图（在容器内执行，无需宿主机装 Pillow）
python3 "$SCRIPT" compare \
  --a "/abs/path/to/scratch/wine_scene1.png" \
  --b "/abs/path/to/scratch/web_scene1.png" \
  --diff-out "/abs/path/to/scratch/diff_scene1.png"

# 6. 结束后必须关闭并清理容器（默认保留 state-dir 便于复验；加 --clean-state 一并清理）
python3 "$SCRIPT" stop --name "<session>"
python3 "$SCRIPT" list
```

- 启动弹窗（如窗口/全屏选择框）可用 `input windows` 查看窗口列表，配合 `capture --full-screen` 与 `input rawclick <x> <y>` / `input rawkey <vk>` 处理。
- 所有截图、diff 图与运行日志只存放于临时/忽略目录，严禁提交到任何仓库；视觉检查截图进入模型上下文前遵循 `screenshot-webp` 规则。

## 2. 画面一致性比对维度

对同一场景或同一逻辑帧（原版 Wine 实机 vs 浏览器核心 dev server / PFB 实例），结合 `compare` 数值指标与逐图视觉检查，逐项核对以下内容：

- **文字**：字体渲染与清晰度、自动换行与行距、对齐方式、描边/阴影、人名框与对话文本内容、编码/缺字/越界裁剪。
- **物品与 UI**：按钮各状态（常规/悬停/禁用/条件隐藏）、道具与图标、边框与对话框、菜单与系统栏、遮罩和弹窗。
- **角色与背景**：立绘位置/缩放/裁剪/图层前后顺序（z-order）、表情/服装/口型/眨眼差分、背景图与镜头移动。
- **动画与特效**：粒子/插件特效、淡入淡出/擦除/卷帘等过渡效果、画面震动/闪光与帧节奏；涉及瞬时跳变、闪烁或转场异常时，使用 `burst --hz 60`（或 `120`）做逐帧亮度与画面对照，避免被低帧率采样误导。

## 3. 游玩深度、分支覆盖与存读档策略

严禁仅比对标题界面或首帧即宣告通过，实机对比必须具备足够游玩深度：

1. **推进足够长度的真实流程**：至少覆盖启动 Logo、标题界面、过场动画与转场、足够长度的连续对话/剧情演出与章节推进，以及关键系统界面（设置、履历、存读档、CG/鉴赏等）。
2. **分支路线尽可能全覆盖**：遇到剧情选项、地图分歧或事件分支前，主动**在分支节点前存盘**（结合游戏内正常存档与 `wine_env.py save-snapshot`，浏览器侧同步保留对应存档/checkpoint），走完一条分支后读档切回，依次覆盖尽可能多的分支路线，避免每次从头重复推进。
3. **以存读档支撑“问题记录与批量修复后精准复验”**：比对期间每当在深层剧情、演出节点或分支中发现画面/动画/逻辑不一致时，**无需立刻中断比对**，直接在问题记录中登记该场景位置、复现步骤与对应存档/快照标签后继续推进全流程；待本轮比对全部完成并统一归类修复后，再按问题清单依次读档/恢复快照跳回各个问题节点，与原版 Wine 实机做同场景/同帧集中复验，确认全部差异彻底消除且未引入新回归。

## 4. 统一归类、通用修复与交付

1. **比对完成后统一归类并证根因**：等完整比对 pass 结束后，汇总本轮全部已记录问题，按子系统与根因合并归类，结合核心源码、资源解析与原生二进制（必要时反汇编确认 ABI/引擎语义）逐类定性（核心缺陷 vs 原版固有行为），避免发现一处改一处的低效循环和局部补丁。
2. **批量通用修复后集中读档复验**：在确认全部根因后一次性完成引擎/格式级通用修复与单元测试；随后依据比对阶段保留的存档/快照，逐一回到各问题节点重新采集浏览器核心画面，与原版 Wine 实机画面及 `compare` 指标复核一致，并顺带推进一段后续剧情确认无连锁回归。
3. **清理环境并完整交付**：对比与复验完成后执行 `wine_env.py stop` 关闭容器。交付报告需列出：
   - 对比游戏、引擎/ABI 版本、覆盖的章节/过场/分支路线与关键存档快照；
   - 比对阶段记录的全部差异（文字/物品/角色/动画）及统一归类后的根因结论（核心缺陷 vs 原版固有行为）；
   - 已落地的通用修复、各问题节点读档复验前后的实机对比证据、回归测试与静态扫描回扫情况；
   - 对比容器已关闭确认与各仓库 checkout 状态。
