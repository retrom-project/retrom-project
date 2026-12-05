---
name: retrom-package-storage
description: 在游戏包内存放、生成、解析或校验由 Retrom 预处理、规范化或离线提取产生的元数据和派生资源时使用；规范 `<projectRoot>.retrom/` 统一目录布局、清单完整性校验以及核心与 runtime 的隔离红线。不用于原始游戏包解压整理（见 `game-archive-normalize`）或补丁运行与审核切换规范（见 `retrom-patch-overlay`）。
---

# Retrom 游戏包存储约定（`.retrom/`）

本 skill 规定 Retrom 在游戏压缩包内存放预处理、规范化与离线提取产物的统一目录结构、路径与完整性约束，以及各核心和 `retrom-runtime` 必须遵守的隔离边界。

## 单一保留目录原则

- **统一收口到 `<projectRoot>.retrom/`**：所有由 Retrom 预处理、规范化或离线静态提取写入游戏包的文件与目录，必须存放在游戏项目根目录下的单一保留目录 `<projectRoot>.retrom/` 内（项目根目录即 ZIP 根时，`<projectRoot>` 为空字符串，路径以 `.retrom/` 开头）。
- **禁止平铺顶层点目录**：严禁在游戏包顶层或项目根目录新增分散的自定义点目录（如 `.runtime-*`、`.retrom-*`），也严禁将派生元数据混入原始游戏资源目录。
- **原始文件只读保留**：向游戏包追加 `.retrom/` 产物时，原始游戏根目录下的原版文件应保持原样，不破坏原版启动路径与资源校验。
- **存量遗留例外**：既有 `molebox` 规范化逻辑可能涉及历史目录 `.retrom-molebox/`，仅作存量兼容识别；所有新增能力、新核心与新预处理产物必须严格落在 `<projectRoot>.retrom/<category>/` 下，不得效仿新增新的顶层点目录。

## 标准目录布局与扩展规则

```text
<projectRoot>
├── ...                              # 原始游戏文件（保持完好不动）
└── .retrom/
    ├── patches/<id>/...             # 静态提取的覆盖资源（脚本、图片、归档、字体等）
    ├── launches/<id>.json           # 经校验的启动方案清单（扁平一级目录，禁止再嵌套子目录）
    └── <category>/...               # 后续新增的预处理元数据、索引或派生资产
```

### `patches/<id>/...`

- 存放对应补丁或覆盖方案的静态资源文件，目录名 `<id>` 标识唯一方案。
- 仅包含该方案所需的覆盖资产，不混入启动清单或其他方案文件。

### `launches/<id>.json`

- 必须直接位于 `<projectRoot>.retrom/launches/` 下（匹配 `^(.*\/)?\.retrom\/launches\/([^/]+)\.json$`），不允许嵌套子目录。
- 字段契约（严格校验未知字段）：
  - **必填字段**：
    - `kind`：核心资源补丁类型标识（如 `KIRIKIRI_RESOURCE_PATCH`、`BGI_RESOURCE_PATCH`）。
    - `version`：协议版本号（正整数，当前为 `1`）。
    - `overlayRoot`：指向本方案覆盖目录的完整逻辑路径，必须位于 `${projectRoot}.retrom/patches/` 下且不含尾部 `/`。
    - `resources`：非空文件事实数组，每项精确包含 `{logicalKey, sizeBytes, sha256}`，与 `${overlayRoot}/` 下的实际文件严格 1 对 1 对应。
  - **可选字段**（按各核心规范启用）：
    - `label`：管理/审核端展示名（去首尾空白后 1–80 字符，不含 ASCII 控制字符；省略时回退为 `资源补丁：<id>`）。
    - `textEncoding`：核心受支持的文本编码枚举值。
    - `fontPath`：完整逻辑路径，必须引用 `resources` 中已登记且位于 `${overlayRoot}/` 内的字体文件。
    - `sourceFiles`：源文件事实数组（每项 `{logicalKey, sizeBytes, sha256}`），必须引用同一项目根目录内且不在 `.retrom/` 下的原始文件（按具体核心契约可为必填或可选）。

### 未来扩展规则

- 后续引入新的包内预处理产物（索引、静默规范化元数据、派生资源映射等），必须在 `<projectRoot>.retrom/<category>/...` 下分配语义明确的分类子目录，遵循相同的路径安全、边界校验与隔离规则。

## 路径安全、归档格式与完整性约束（Fail Closed）

1. **POSIX 相对路径安全**：所有 `logicalKey`、`overlayRoot`、`fontPath` 均须为使用 `/` 分隔的合法相对路径，严禁 `..`、`.` 路径段、前导 `/`、反斜杠 `\`、空字节 `\0` 或重复逻辑路径；写入核心运行选项的相对路径（去除 `<projectRoot>` 前缀后）须遵守选项长度上限（如 ≤ 240 字符）。
2. **无压缩 STORE ZIP 兼容**：生成或更新含 `.retrom/` 的游戏包时，必须采用 `ZIP_STORED`（压缩方式 `0`，兼容 ZIP64），避免破坏按偏移随机读取与内容校验；打包与校验流程遵循 [game-archive-normalize](../game-archive-normalize/SKILL.md)。
3. **有界读取与 1 对 1 完整性校验**：
   - 清单文本字节数、单项目清单数量及单清单资源条目数均须设有上限（当前基准：单清单 ≤ 256 KiB、单清单资源 1–10,000 项、单项目最多 62 份清单），并验证清单文本字节与不可变文件事实（`sizeBytes`、`sha256`）完全一致。
   - `resources` 中每条记录都必须位于 `${overlayRoot}/` 内且与包内文件大小、SHA-256 完全匹配；同时包内 `${overlayRoot}/` 下的每一个文件都必须出现在 `resources` 中。
   - 同一项目下不同清单不得声明重复的 `overlayRoot`。
4. **闭环失败（Fail Closed）**：发现未登记的孤立覆盖文件、哈希或大小不一致、跨项目引用、越界路径或非法 schema 时，必须明确报错终止（如 `RUNTIME_PATCH_MANIFEST_INVALID`），严禁静默跳过或部分挂载。

## 核心与 `retrom-runtime` 隔离红线

所有已接入和新接入的核心与 `retrom-runtime` 必须统一遵守以下隔离要求：

- **默认完全不可见**：基础内容发现、入口文件检测（`chooseFile` / 入口候选枚举）、虚拟文件系统（VFS）扫描、`SYNC_WORKER` 分组以及按需/全量预加载，在未显式启用覆盖层时必须忽略 `<projectRoot>.retrom/` 下的全部文件与目录。
- **按需最小挂载**：仅当显式选择了某个经校验的覆盖方案时，才将该方案对应的 `.retrom/patches/<id>/` 挂载到运行覆盖层；不得把 `.retrom/launches/` 清单本身或未选中的 `.retrom/` 目录暴露给游戏主文件视图。
- **原版行为零漂移**：向合规游戏包添加 `.retrom/` 后，在不启用覆盖层的情况下，入口识别、资源加载和原版存档身份均须与未添加前完全一致。

## 关联文档

- 补丁静态提取边界、核心覆盖层、runtime 存档隔离与审核阶段切换流程：[retrom-patch-overlay](../retrom-patch-overlay/SKILL.md)
- 原始游戏包规格化与 STORE ZIP 校验：[game-archive-normalize](../game-archive-normalize/SKILL.md)
- 新核心首次接入与跨仓验收顺序：[retrom-core-integration](../retrom-core-integration/SKILL.md)
