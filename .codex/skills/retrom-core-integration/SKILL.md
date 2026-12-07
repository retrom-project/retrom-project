---
name: retrom-core-integration
description: 在 Retrom 首次接入新的浏览器游戏核心，或为已接入核心扩展平台且涉及内容加载时使用；协调核心仓库、retrom-runtime 与 Retrom 的实现、候选验收和正式发布。不用于单纯的版本升级、输入或存档行为修改、调研或 PFB 生命周期管理。
---

# Retrom 核心集成

本 skill 指导新核心首次接入，以及已接入核心扩展平台时的内容加载集成。单纯的输入、存档、退出、性能或版本维护按所属仓库规范处理；能力验收仍由各仓 `AGENTS.md` 和产品 Case 规定。

## 职责与事实源

按核心实际架构选择 Provider，不能预设所有核心都属于 EmulatorJS。先阅读所选 Retrom、retrom-runtime 的适用 `AGENTS.md`；已有独立核心仓库时还要阅读其 `AGENTS.md`、`retrom-fork.json`（如有）和维护文档。从所选 Retrom checkout 的 `workspace/manifest.yaml` 确认仓库、维护分支与依赖关系。Retrom 的 `docs/core-runtime-validation.md`、`docs/project-acceptance.md` 和 `docs/dependency-management.md` 分别负责能力边界、产品 Case 与正式依赖。这里规定跨仓顺序，不替代各仓的门禁。

独立核心仓库或 fork 拥有第三方核心源码、构建、许可证与核心 Release；retrom-runtime 拥有 Provider 来源、Target declaration、adapter 与 checkpoint codec；Retrom 拥有平台、内容识别、BIOS、Target binding、正式 Provider 选择与产品验收。不要在 runtime 中临时编译第三方核心，也不要为新核心增加绕过公共 Provider/Launch 的宿主专用入口。

**核心、retrom-runtime 与 Retrom 集成必须保持引擎与格式通用性，禁止按具体游戏做特例适配。** 多游戏验证用于暴露并修复引擎、格式、编码、渲染、输入与存档等通用缺陷，使同一引擎下未测试过的游戏也能可靠运行。不得在核心、retrom-runtime 或 Retrom 代码中引入按游戏维护的白名单，不得按游戏标题、名称、目录名或包摘要（hash）做分支判断或特例处理，也不得硬编码特定游戏的密钥、规则或规避逻辑；真实的格式差异须通过可验证的二进制文件头、结构元数据、格式规范或显式配置项通用处理。

本地 `RETROM_MODE=test` 开发实例的默认测试账号为 `test/test`。产品验收先使用该账号；环境已显式覆盖账号或密码时以实际配置为准。若登录失败，先核对测试模式与配置，确认没有可用测试凭据后再向用户询问。不要将此账号用于正式环境。

## 游戏包存储与补丁覆盖约定（`.retrom/`）

所有由 Retrom 预处理、规范化或离线静态提取写入游戏包内的文件与目录，必须统一收口在 `<projectRoot>.retrom/` 下（如 `patches/<id>/` 与 `launches/<id>.json`），核心与 `retrom-runtime` 在未启用覆盖层时必须统一忽略 `.retrom/`，严禁平铺新增顶层点目录。目录布局、清单完整性校验与隔离红线见 [retrom-package-storage](../retrom-package-storage/SKILL.md)。

当新接入核心需要支持第三方补丁覆盖或管理/审核阶段多方案切换时，遵循 [retrom-patch-overlay](../retrom-patch-overlay/SKILL.md) 统一实现非执行静态提取、核心 `overlayRoots` / `overlayFontPath`、`retrom-runtime` 清单发现与存档身份隔离，以及管理端共享 `LaunchSchemeSelector` 接入（不在玩家游戏详情页暴露多入口切换 UI）。

## 视觉小说专项验收

核心或本次接入的 Target 用于运行视觉小说时，须在准备真实样本和规划 Case 前读取 [视觉小说专项验收](references/visual-novel-acceptance.md)。本分类叠加原有核心集成要求，覆盖画面与字体（默认原始画面渲染）、普通及快速存读档、同步频率、截图、多槽位、存档页按钮、帧率、游戏底部工具条、自绘弹窗与 CG/Scene 模式（如有）；不替代原有输入、新 Launch 恢复、Content I/O 或其他准入门禁。

**视觉小说默认画面模式约定：** 所有视觉小说类 Target 须在 `retrom-runtime` Target 声明中统一使用 `videoModes: ["original", "smooth"]`（移除 `"pixel"`），确保画布与播放器默认按**原始画面（`original` / `image-rendering: auto`）**渲染，禁止为视觉小说核心启用或默认使用 `pixel`（锐利像素）模式；同时确认核心/隔离桥接支持 `setVideoMode("original")`、Retrom 平台分类（`platform-category.ts`）已归入 `"visual-novel"`，且模拟器设置面板默认选中“原始画面”且不出现“锐利像素”。

游戏覆盖数与逐款检查按专项清单统一执行，候选和正式包分别满足要求。候选专项未通过时不得进入正式发布；正式包专项未通过时不得宣称复验通过或集成完成。任一必需条件不满足、未执行或缺少证据，均须继续优化、修复和复测，直到全部适用条件满足。

## 实施顺序

1. **确定接入边界。** 查明上游来源与再分发许可、浏览器构建方式、游戏文件与 BIOS/外设要求、资源体量、核心是否能按偏移读取内容及已知限制。逐平台核对核心实际支持的内容格式、扩展名、主文件与伴随文件、BIOS，以及 Retrom 当前的平台识别和 Target binding；标明核心能运行但产品尚未暴露的组合，用真实样本确定接入范围。确认有会话授权使用的游戏/BIOS；没有实际样本时明确产品验收会被阻断，不能用模拟画面替代。除上述公开测试账号外，第三方游戏、BIOS、凭据与核心构建产物不得提交到仓库。
2. **准备隔离源码与正式核心 Fork。** 跨仓实施使用命名 PFB，并按 [retrom-pfb-workflow](../retrom-pfb-workflow/SKILL.md) 准备同一 PFB 树中的 Retrom、runtime 与 core worktree。新增依赖只改该 PFB 的 Retrom `workspace/manifest.yaml`。若用户明确要求直接修改基线，遵从用户范围。
   **凡是基于 GitHub 公开上游仓库集成的第三方核心，必须通过 GitHub Fork 机制在 `retrom-project` 组织下创建正式 Fork（如 `gh repo fork <upstream-owner>/<upstream-repo> --org retrom-project --clone=false` 或等价 GitHub Forks API），保留 GitHub Fork Network 上游关系后再基于维护分支（`retrom/<baseline>`）开发与推送；严禁先本地 `git clone` 上游再通过 `gh repo create` 建空仓库推送代码。** 仅两类情况允许在 `retrom-project` 下创建非 Fork 独立仓库（`fork: false`）：（a）无单上游源码树可分叉的自研独立核心或纯封装仓库（按 `sourceKind: "original"` 管理，如 `catsystem2-web`、`renpy-web`）；（b）上游托管在非 GitHub 平台（如 GitLab）导致 GitHub 无法建立 Fork 关系，须在 `retrom-fork.json` 与仓库说明中明确标注镜像来源。首次向新核心仓库推送代码、提 PR 或发布前，须通过 `gh api /repos/retrom-project/<repo>` 核验 `fork == true` 且 `parent.full_name` 与上游一致（上述两类合法独立仓除外）；若尚未获得远端 fork/写入授权或缺少权限，须先向用户确认，不得以新建空仓绕过。fork 存在时按其维护分支开发，不把 Retrom 补丁写入上游镜像分支；是否 fork 或向远端写入以本次会话授权为准。
3. **收敛核心 fork CI。** fork 后、首次推送集成改动前，检查全部 CI 配置及其引用的工作流、脚本、job 和构建矩阵。在 fork 维护分支移除与 Retrom Web 集成无关的 CI，包括桌面/移动端、多操作系统和多架构的原生二进制构建、打包及上游专用发布；runner 和矩阵只保留 Web 构建、浏览器验证及其必需工具所需的范围。上游缺少以下任一类 CI 时，在 fork 中补齐：

   **PR 质量检查：** 通过 `pull_request` 触发，执行与 Web 路径有关的静态检查、测试、Web 构建和浏览器启动检查；与 tag 发布复用同一 Web 构建入口。

   **Tag Release：** 按仓库的发布 tag 规则配置 `push.tags`，在 tag 创建/推送时自动按其指向的 commit 构建 Web 发布包，创建对应 tag 的 Release 并附加供 runtime 固定引用的可下载资产，包含所需运行资源、许可证、来源元数据与摘要；仅上传临时 CI artifact 不算完成。

   CI 入口只保留上述两类；移除普通分支 `push`（含默认分支与合并后）、定时等其他触发器。tag 的 `push.tags` 属于发布入口；可复用工作流仅作为这两类入口的内部实现。核对最终事件过滤器及实际 job/矩阵，确认普通分支推送不会重复运行 CI。
4. **完成核心候选。** 新核心或需修改核心时，在独立核心仓库或 fork 中实现 Web 构建、浏览器检查和 Release 所需的资产、许可证、来源元数据；明确 adapter ABI。对同一输入重复构建并比较完整归档的字节摘要，包含 tar/zip 元数据，不能只比较其中的 JS/WASM。通过 PFB 的显式 core build 取得候选字节；第三方核心源码和补丁留在核心仓库。仅扩展已有核心的 Target/adapter 且核心字节不变时，复用已固定的核心资产。
   默认须尽可能实现符合 runtime 规范的即时或游戏原生存档，并验证新 Launch 恢复。`NO_SAVE` 只用于用户明确允许该平台不支持存档的范围；核心当前没有序列化接口、实现困难或缺少测试素材本身都不构成启用许可。该语义在现有公共契约中由 `capabilities.checkpoint: false` 与 `checkpoint: null` 表示，宿主也须明确提示不能创建或恢复存档。不生成占位 checkpoint，也不能把分数、设置或 NVRAM 冒充进度恢复。保留尝试实现存档的事实、限制和未来补齐条件；其他平台的存档准入不随之放宽。
5. **登记 Provider Target。** 在对应 Provider 来源清单声明候选或已发布的固定来源，在 Provider catalog 声明独立 Target、运行文件、选项和能力；两处职责不能互换。实现新核心所需的 adapter，并按 runtime 仓库规范补齐准入回归；具体输入与存档契约由所属仓库维护，视觉小说还须满足本 skill 的专项验收。先定位核心或封装层的共享文件系统入口；可统一接入时，让文件打开、定位、读取和关闭通过 retrom-runtime 的 Content I/O，避免按光盘格式或平台另设下载旁路。确需格式专用桥接时，记录共享入口无法覆盖的原因，并验证其他格式仍走原有路径。
   核心能够按需随机读取游戏内容时，使用通用 Range reader/session 管理网络请求、分块缓存、校验、取消和生命周期，核心桥接只转发必要的文件操作。必须先完整物化内容时，使用 runtime 的公共持久缓存，以稳定内容身份复用并校验文件字节数；不能只依赖浏览器 HTTP 缓存。一个核心支持多个平台时，在共享加载路径实现并复用相应能力，平台可以有各自的格式、BIOS 和 Target 配置，但不得为每个平台另造下载路径。
   **Content I/O 与全量缓存必须成对接入。** 凡支持 Content I/O 的核心，其每个接入 Content I/O 的 Target 都必须同时支持统一全量缓存；缺少全量缓存能力时，该 Target 不得通过集成准入、合入或发布。按需读取与全量缓存须复用同一公共持久缓存和稳定内容身份。按需模式继续保持有界读取；显式选择 `contentLoading: "PRELOAD"` 时，在引擎启动前以有界内存完成全部游戏内容的缓存并校验完整性，上报下载进度、支持退出取消，保持缓存租约至会话退出。全量缓存不可用或写入失败时明确失败，不能静默退回网络读取并宣称下载完成。
6. **接入 Retrom 产品。** 补平台与格式识别、BIOS/依赖装配、`providerId + targetId` binding 和对应文档、产品 Case。不得用默认 Target 回退掩盖声明缺失。根据 Target 的实际加载能力声明并验证启动 UI：`ON_DEMAND_AND_PRELOAD` 显示按需与全量两个选项；`PRELOAD_ONLY` 固定显示“下载完成后开始”；尚未接入统一缓存的 Target 隐藏缓存模式选择，保持原加载方式。第三方测试素材只走授权输入，不能进入 Git、Provider 归档或镜像；自有或明确可再分发的 fixture 遵守 Retrom 仓库准入规则。
7. **验收候选。** 用同一 PFB 的核心与 runtime 构建完整 Provider 候选，验证资产身份与摘要；走真实 Retrom 上传/导入、Review Preview、发布和 Product Launch，完整执行新核心适用的产品 Case。视觉小说按专项清单逐游戏验收，通用 Case 通过不能替代专项通过。先在 Review Preview 中确认浏览器线程与 WASM 初始化、文件挂载和首帧，再执行后续能力 Case；构建成功本身不代表浏览器能够启动。按需模式下的 Range 路径须验证启动前不会整包物化、读取请求有界；完整物化路径须跨两个独立 runtime 实例核对网络请求，确认再次启动不会重复下载整包。多平台共享核心时覆盖各平台 Target，确认使用同一核心加载机制。检查各浏览器运行阶段的 console；出现报错时，包括以 warning 级别输出的 WebGL/API 错误，须分析来源、修复并复测，不能仅凭数据断言和截图通过判定候选通过。
   每个接入 Content I/O 的 Target 都须验证冷缓存全量下载覆盖全部游戏内容、完成后可断网游玩并响应真实输入，以及退出后用独立 runtime 实例创建新 Launch 的缓存复用。支持按需模式时，切回 `ON_DEMAND` 后启动和游玩不得触发游戏内容网络请求；仅支持 `PRELOAD_ONLY` 时，重复启动同样不得重复下载。禁用浏览器普通 HTTP 缓存后记录完整缓存的文件数、字节数和新 Launch 的游戏内容请求数，不能只凭下载完成提示或首帧判定通过；页面、鉴权、Provider 程序和远程存档请求须与游戏内容请求区分。另行验证预下载进度、下载中退出取消及缓存失败提示。
   每个新增平台 Target 至少用一个真实、可游玩的游戏验证手柄输入。先核对该游戏实际使用的核心按键映射，确认开局必需按键（如投币、Start）没有映射到 `SWITCH_NOTHING` 等无效操作；再从 Retrom 产品页面实际操作手柄，记录操作前状态、按键及操作后可观察的游戏状态，确认能进入可玩状态并完成方向和主要操作。调试面板提供按键显示时，核对其显示与实际按键一致。仅收到浏览器按键事件、调用了输入接口或看到待机动画变化，均不能算输入 Case 通过；无法证明状态转换时，明确标记该 Case 未通过并保留证据。
   接入改动触及共享内容加载、宿主显示或渲染路径时，选有代表性的现有核心做回归。涉及高分辨率或性能时，记录实际渲染尺寸、帧率和主线程负载；缩小并恢复浏览器视口后，核对 iframe、画布尺寸与游戏原有宽高比。通用像素预算和布局问题应在所属共享层解决，不为单一平台增加特例。保留错误记录、结构化结果和当次截图，并逐图检查。修复失败后重跑原 Case；单一游戏通过仅证明该样本，多游戏验证须落到通用缺陷修复而非个案绕过。评审与验收时须核查核心、retrom-runtime 与 Retrom 改动，确认未引入按游戏维护的白名单或基于游戏身份的特例分支。
8. **按依赖顺序发布。** 候选通过后，若核心资产改变，先确认基于 GitHub 上游的核心仓库为正式 Fork（`fork: true` 且 `parent.full_name` 指向目标上游）且核心 fork 的 PR 质量检查通过，再按 fork 维护规则合入并发布不可移动的核心 tag，确认 tag 自动触发的 Web 发布流水线通过，复核对应 tag 的 Release 资产、许可证、commit 与摘要；再把 runtime 的候选来源换成固定的 repository、tag、commit、asset 与 ABI。核心资产未变时沿用已有固定来源。运行 runtime 的 Provider/聚合门禁，合入并发布 runtime tag；最后用 Retrom 的 `runtime-provider-pin-release` 固定已发布 runtime tag，准备并导入正式 Provider，重跑同一产品 Case。Retrom 合并前核对 PR 的 `branch-image/build` 通过，不在本地为发布门禁重复构建双镜像；GHCR 分支镜像只供测试，生产镜像由 Retrom tag 流水线独立构建并发布。正式锁定中不得出现候选摘要、工作树路径或浮动分支。PR、合入、tag 和对外发布须由本次或此前会话的用户授权覆盖；已授权时直接推进。

## 正式复验与交付

正式包复验要核对实际运行的 core、Provider Bundle/module 和版本，并覆盖产品 Case 声明的每个阶段；视觉小说须用正式资产按专项清单及游戏覆盖数重新复验，不能仅引用候选结果。如果复用已发布游戏而跳过 Review Preview，须另行验证正式资产的审核预览；无法完成时按验收规范报告缺口，不能宣称正式版全链路通过。

交付时报告各仓分支、PR/tag/Release、新增/改动核心仓库的 Fork 归属核验（`fork: true` 与 `parent.full_name`，或说明合法独立/非 GitHub 镜像仓）、核心 fork 的 CI 精简/补齐项及 PR 检查与 tag 发布流水线结果、真实运行的资产摘要、候选与正式 Case 结果、逐图复核结论、未覆盖的 BIOS/外设/游戏范围、PFB 状态，以及基线 checkout 和工作树是否干净。视觉小说附专项清单规定的逐游戏结果和覆盖证据。只记录已验证的能力与发布结果。
