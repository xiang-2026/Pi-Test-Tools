# 测试用例智能生产平台 · Test Case Studio

基于 **Pi Coding Agent SDK + TypeScript + SQLite + Next.js + React** 的二次开发实现，覆盖需求分析到测试用例生产的定制化流程（对应《需求文档PRD v1.1》与《UI原型-总览 v1.0》）。

## 技术栈

| 层级 | 选型 | 说明 |
|---|---|---|
| Agent 运行时 | Pi Coding Agent SDK | Skill 机制、对话流、工具调用（`skills/`、`extension/`） |
| 扩展语言 | TypeScript | 自定义 Extension 与 Skill |
| 数据层 | SQLite（Node 内置 `node:sqlite`） | 结构化数据统一存储，无需原生依赖编译 |
| 前端 | Next.js（App Router）+ React | 对话流走 SSE；CRUD 走 Server Actions |
| 文档解析 | MarkItDown（默认）/ MinerU / 内置本地 | PDF / Word / PPT / Excel / 图片 → Markdown，保留标题、表格、图片（`src/lib/parse/`）；在「系统设置 → 文档解析」选择方式与应用范围，失败自动回退内置 pdfjs / mammoth |
| LLM | 本地 / 云端 OpenAI 兼容接口 | 经 API Key 调用；未配置时使用内置本地规则引擎（MVP1 无增强 fallback） |

> 说明：PRD 数据层选用 `sqlite-vec`。本实现将向量以 JSON 落地并配合 FTS5 + 字符 n-gram 相似度完成混合检索；接入 `sqlite-vec` 扩展时只需替换 `src/lib/knowledge.ts` 的检索实现，其余不变。

## 运行环境

- Node.js ≥ 22.19（Pi 运行时要求；`node:sqlite` 需要 Node ≥ 22.5）

## 快速开始

```bash
npm install
cp .env.example .env      # 可选：填入 LLM_API_KEY 启用云端模型
npm run dev               # http://localhost:3000
```

首次启动会自动建库并写入示例数据（`data/test-case-studio.db`）。重置数据：`npm run db:reset`。

## 一键启动（推荐）

无需手动安装 Node.js 与依赖，脚本会自动完成全部准备并启动服务：**检查 Node ≥ 22.19（缺失或过旧时从官方发行版下载便携版到项目 `.runtime/`，不修改系统环境、无需管理员权限）→ 初始化 `.env` → `npm install` → 端口检查 → 启动服务 → 就绪后自动打开浏览器**。

| 平台 | 命令 |
|---|---|
| macOS / Linux | 终端执行 `bash start.sh`（已加执行权限时可直接 `./start.sh`） |
| Windows | 双击 `start.bat`，或命令行 `start.bat`（实际逻辑在 `scripts/start.ps1`，无需手动改执行策略） |

可选参数（三平台通用，透传给 `scripts/launch.mjs`）：

| 参数 | 说明 |
|---|---|
| `--port <N>` | 指定端口（默认 3000；默认占用时改用 `--port 3001`） |
| `--prod` | 生产模式：先 `next build` 再 `next start`（默认开发模式） |
| `--no-open` | 就绪后不自动打开浏览器 |
| `--reinstall` | 强制重新安装依赖 |
| `-h` / `--help` | 查看帮助 |

环境变量：

| 变量 | 说明 |
|---|---|
| `NODE_VERSION` | 固定自动下载的 Node 版本（默认自动取 v22 最新 LTS，解析失败回退 `22.23.5`） |
| `NODE_DIST_MIRROR` | Node 发行版镜像，默认 `https://nodejs.org/dist`（内网可指向自建镜像） |
| `NODE_SKIP_DOWNLOAD` | 设为 `1` 禁止自动下载 Node，缺失时直接报错（离线环境自备 Node 时使用） |
| `NPM_REGISTRY` | npm 安装镜像，如 `NPM_REGISTRY=https://registry.npmmirror.com bash start.sh` |
| `PORT` | 默认端口（`--port` 参数优先） |

说明：

- 自动下载的 Node 解压在项目 `.runtime/` 目录，删除该目录即可彻底清理；不影响系统已装的 Node。
- Alpine（musl）用户：x64 会自动选用官方 `linux-x64-musl` 包；arm64 musl 无官方包，请自行安装 Node ≥ 22.19。
- 离线/内网环境：可预先把对应平台的 Node 解压到 `.runtime/node-v<版本>-<平台>/`，或设置 `NODE_SKIP_DOWNLOAD=1` 并自备 Node；依赖安装可用 `NPM_REGISTRY` 指向内网 npm 镜像。
- 首次启动包含下载与依赖安装，视网络情况可能需要几分钟；后续启动直接跳过。

> 注意：`next dev` 与 `next build` 共用 `.next` 目录。运行 `npm run build` 前请先停止 dev server，否则 dev 页面的 CSS/JS 静态资源会被生产构建覆盖，表现为页面无样式、控制台出现 `_next/static/...` 404。

## 构建脚本（区分生产 / 测试开发）

除一键启动外，项目提供 [build.sh](build.sh) 用于手动控制构建流程，按模式区分生产与测试/开发：

```bash
bash build.sh [prod|dev] [选项]
```

| 模式 | 命令 | 说明 |
|---|---|---|
| 生产（默认） | `bash build.sh` 或 `bash build.sh prod` | `NODE_ENV=production`；默认执行 TypeScript 类型检查；依赖缺失或 `--install` 时用 `npm ci` 严格按 lockfile 安装 |
| 测试 / 开发 | `bash build.sh dev` | `APP_ENV=development`；默认跳过类型检查（更快）；依赖缺失或 `--install` 时用 `npm install` |

选项：

| 参数 | 说明 |
|---|---|
| `--clean` | 构建前清理 `.next` 目录 |
| `--install` | 强制重新安装依赖 |
| `--skip-typecheck` | 跳过类型检查（生产默认开启时使用） |
| `--typecheck` | 强制执行类型检查（开发默认跳过时使用） |
| `--env-file <path>` | 指定环境变量文件（覆盖默认选择） |
| `--start` | 构建完成后立即启动服务（prod 走 `next start`，dev 走 `next dev`） |
| `--port <N>` | 配合 `--start` 指定端口（默认 3000） |
| `-h` / `--help` | 查看帮助 |

环境变量文件加载优先级：生产 `.env.production.local` → `.env.production` → `.env`；开发 `.env.development.local` → `.env.development` → `.env.local` → `.env`。也可用 `--env-file` 直接指定。

示例：

```bash
bash build.sh prod --clean --start   # 清理缓存 → 生产构建 → 启动服务
bash build.sh dev --typecheck        # 测试构建并执行类型检查
```

说明：

- 脚本要求 Node.js ≥ 22.19，优先使用系统 Node，否则自动复用 `start.sh` 下载到 `.runtime/` 的便携运行时。
- 构建完成后校验 `.next/BUILD_ID` 并输出构建耗时；`dev` 模式构建时通过 `APP_ENV` 区分环境，避免破坏 Next.js 构建行为。
- 同样受上文注意约束：构建前请先停止正在运行的 dev server。

## 页面与功能（对应 PRD §5）

| 页面 | 路由 | 功能 |
|---|---|---|
| 首页（仪表盘） | `/` | 用例数据饼图/排名、编辑记录分页与删除；统计卡可跳转项目管理/用例管理 |
| 用例生成 | `/production` | 对话驱动的工作流：需求解析→澄清→拆解→知识库检索→测试点→用例→评审→确认；阶段产出可编辑/锁定；需求三种输入方式 |
| 用例管理 | `/test-cases` | 筛选、编辑、删除（二次确认）、重新生产、用例导出（选字段 + Excel/CSV） |
| 项目管理 | `/projects` | 筛选、新建/编辑弹窗（负责人多角色、必填校验）、项目PRD 在线编辑、删除二次确认 |
| 知识库管理 | `/knowledge-base` | 侧边栏一级目录 + 项目子知识库；点击一级目录进入知识库首页对话，点击子项进入单库详情页（概览 / 内容分块 / Wiki 页面 / 图片与描述 / 知识图谱） |
| 使用说明 | `/help` | 文档站式三栏：页面导航 + 正文 + 本页目录（滚动高亮）、文档反馈、上下篇 |
| 系统设置 | `/settings` | 模型服务 / MCP / 文档解析 / 知识库 / 技能与任务流 / 用例 Flow 等全局设置 |

## 工作流阶段与 Skill（对应 PRD §5.4 / §9.1）

| 阶段 | Skill | 调用 |
|---|---|---|
| 需求解析（内部前置，不在对话工作流中展示） | `prd-analysis` | `/skill:prd-analysis` |
| 需求澄清 | `prd-clarify` | `/skill:prd-clarify` |
| 需求拆解 | `prd-disassemble` | `/skill:prd-disassemble` |
| 需求增强 | `prd-to-rag-enhance` | `/skill:prd-to-rag-enhance` |
| 生成测试点 | `generate-testpoint` | `/skill:generate-testpoint` |
| 生成测试用例 | `generate-testcase` | `/skill:generate-testcase` |
| 用例评审 | `testcase-review` | `/skill:testcase-review` |

- Skill 定义见 `skills/<name>/SKILL.md`，`disable-model-invocation: false`，允许手动触发。
- 编排层：`src/lib/agent/orchestrator.ts` 负责阶段流转、LLM 调用、容错降级与结构化输出校验。
- Prompt 与 `src/lib/agent/skills.ts` 保持一致，便于 Web 侧与 Pi SDK 侧共用。

## 知识库与 RAG（本地实现）

知识库采用「一级目录 + 项目子知识库 + 单库详情页」结构：侧边栏「知识库」是一级目录，下挂具体项目知识库；点击一级目录进入知识库首页对话，点击子项进入详情页。详情页按「概览 / 内容分块 / Wiki 页面 / 图片与描述 / 知识图谱」组织，编辑抽屉只保留基本信息、路径、内容导入与目录同步。「本地 wiki」支持一套完整的本地检索增强，不新增服务或图数据库：

- **知识库问答（ai-knowledge-base）**：单库「本地 wiki」的问答 / 检索 / 新增 / 更新由 `.pi/skills/ai-knowledge-base` 主脑技能驱动。服务端为每次会话构建受沙箱约束的 `kb_*` 工具（列目录、读文件、检索、提案写入），技能先定位库并读取根目录 `CLAUDE.md`（或 `AGENTS.md`）与 `README.md`，再按库内规则检索或写作；所有写入只生成待确认提案，用户在 `/knowledge-base/chat` 确认后才落盘，并自动触发目录同步，因此 Wiki 页面、分块、图片与图谱等现有展示不变。`Raw/` 为只读素材，规则/索引文件不参与页面同步。全部知识库与在线库仍保留旧的静态上下文通道。

- **目录同步**：扫描 Markdown / TXT / PDF / Word 等文档与图片；图片复制到 `data/uploads/kb/<kbId>/` 并重写为 `/api/files/...`；`[[Page]]`、`[[Page|别名]]` 与相对 Markdown 链接写入 `wiki_links`；文件内容哈希未变时跳过，文件删除后清理分块 / 页面 / 链接。
- **Wiki 页面模型（对齐 WeKnora）**：`wiki_pages` 保存当前版本的完整 Markdown（content）、一行摘要（summary）、slug、aliases、source_refs/chunk_refs、in_links/out_links 与 version；`wiki_folders` 保存目录树（邻接表 + 物化 path），`wiki_page_revisions` 保存被替换的历史版本（内容变化才 bump version），`wiki_page_issues` 预留问题表。详情页默认进入「Wiki 工作台」：左侧页面树（目录 + 筛选），右侧浏览正文、出入链与历史版本；支持**新建 / 编辑 / 删除页面**、**导入 Markdown 文件**与**上传图片插入正文**（图片落盘 `/api/files` 并在正文直接显示）。人工维护的页面（edit_source=user）不会被目录同步清理。
- **图片描述**：在详情页「图片与描述」页签点击「生成图片描述」，分批调用当前激活模型的视觉能力，生成独立的 `image_caption` 分块；模型不支持图片或调用失败时回退到 alt / 文件名。描述参与文本向量检索，命中时返回原图 URL。
- **实体图谱**：在详情页「知识图谱」页签点击「构建图谱」，按 wiki 页面、知识导入与历史用例来源抽取实体 / 关系，写入 `kg_nodes` / `kg_edges` / `kg_extractions`；按内容哈希、Prompt 版本和模型缓存，来源变化自动失效；检索阶段追加 `kind=graph` 的 1 跳路径（附原文依据与来源页面）；「查看图谱」使用内置 SVG 预览，不引入 G6/Cytoscape 等前端依赖。
- **检索融合**：向量 + 关键词 + wiki 链接扩展 + 图谱路径；`prd-to-rag-enhance` Skill 要求引用图谱路径和图片依据时注明来源，不得自行补充关系。

建议使用顺序：保存并同步目录 → 生成图片描述 → 构建图谱 → 在用例生成里执行「知识库检索」。

## 架构

```
Next.js(App Router)
 ├─ app/*            页面与 API 路由（/api/chat、/api/kb-chat 为 SSE 流）
 ├─ components/*     布局、UI、图表、各页面客户端组件
 ├─ actions/*        Server Actions（CRUD）
 ├─ lib/db/*         node:sqlite 连接与 Schema（PRD §4.1）
 ├─ lib/agent/*      LLM 提供方、Skill 注册、编排器、本地规则引擎
 └─ lib/knowledge.ts 混合检索与知识回流
skills/<name>/SKILL.md   Pi Skill 定义（阶段执行指令的唯一事实来源，lib/agent/skills.ts 仅作缺失时的内置回退）
```

## 环境变量

| 变量 | 说明 |
|---|---|
| `LLM_PROVIDER` | 提供方标识，默认 `openai-compatible` |
| `LLM_BASE_URL` | OpenAI 兼容接口地址 |
| `LLM_API_KEY` | 留空则使用内置本地规则引擎 |
| `LLM_MODEL` | 模型名称 |
| `PI_SDK_PATH` | （可选）指向本地 `pi-main` 源码，启用 Pi Agent 原生能力 |
| `PI_CONTEXT_WINDOW` | （可选）Pi 会话的上下文窗口，默认 `32000`；知识库问答与阶段技能共用 |
| `PI_MAX_TOKENS` | （可选）Pi 单次响应上限，默认 `8192` |
| `DOC_PARSE_METHOD` | 文档解析方式的 .env 回退值：`markitdown`（默认）/ `mineru` / `local`；推荐在「系统设置 → 文档解析」中选择，设置页的值优先 |
| `MARKITDOWN_BIN` | （可选）MarkItDown 命令行；默认依次查找 PATH 中的 `markitdown`、`uvx`（自动 `uvx --from markitdown[all] markitdown`）。MarkItDown 需 Python ≥ 3.10，`pip install 'markitdown[all]'` 或安装 [uv](https://docs.astral.sh/uv/) |
| `MINERU_API_TOKEN` | MinerU 精准解析 Token（.env 回退值；推荐在「系统设置 → 文档解析」中配置，设置页的值优先且立即生效）。解析方式选 MinerU 时：有 Token 走精准解析，无 Token 自动走 Agent 轻量解析（≤10MB / ≤20 页） |
| `MINERU_ALLOW_AGENT` | 默认 `true`；设为 `false` 禁用无 Token 的 Agent 轻量解析（此时无 Token 直接回退本地解析） |
| `MINERU_MODEL_VERSION` 等 | （可选）`MINERU_BASE_URL` / `MINERU_MODEL_VERSION`（pipeline / vlm）/ `MINERU_LANGUAGE` / `MINERU_IS_OCR` / `MINERU_TIMEOUT_MS`，见 `.env.example` |
| `APP_DB_PATH` | SQLite 文件路径，默认 `./data/test-case-studio.db` |
| `APP_UPLOADS_DIR` | 解析产物（文档图片）目录，默认 `./data/uploads`，经 `/api/files/*` 对外提供 |
| `KB_LOCAL_ROOT` | 本地 wiki 根目录，默认 `./data/wiki`；知识库路径填相对名称时按此目录解析，也可直接填绝对路径 |

## 已知边界

- 知识库问答：`ai-knowledge-base` 技能仅用于**单库「本地 wiki」**；「全部知识库」与在线库仍使用旧的 20 条静态上下文通道。技能依赖 Pi Agent 与当前激活模型（不受 `PI_AGENT` 开关影响），未配置模型时降级为只读关键词检索；写入必须经对话页确认，且只支持在库内新建/覆盖/追加 Markdown，不支持移动或删除文件。运行环境没有 Obsidian CLI，技能按文件工具降级执行。
- 知识库规则/索引（根目录 `CLAUDE.md`、`AGENTS.md`、`README.md`）与 `Raw/` 不参与目录同步，不会出现在 Wiki 页面树或检索分块中；它们仅供 Agent 按库规则读取。
- 文档解析：文本类（MD/TXT）直接入库；其余格式按「系统设置 → 文档解析」选择的方式转换为 Markdown（下拉可选 MarkItDown（默认）/ MinerU（三方）；内置本地解析仅作失败回退），并可按入口（用例生成上传 / 项目 PRD 导入）勾选启用，未勾选的入口用内置本地解析。
  - **MarkItDown（默认）**：调用本机 `markitdown` CLI（microsoft/markitdown，MIT；需 Python ≥ 3.10，或安装 uv 后零配置通过 `uvx` 运行——先以 `--offline` 使用本地缓存，缓存不可用才联网，避免每次解析都依赖网络），标题 / 列表 / 表格保留为 Markdown，Word / PPT 内嵌图片以 `--keep-data-uris` 导出后落盘为 `/api/files/...`；PDF 为文本层提取，扫描件无 OCR。
  - **MinerU**：云端解析 API。配置 Token 走精准解析（版面还原 + OCR + 公式，≤200MB / ≤200 页，图片随结果包落盘到 `data/uploads/mineru/<id>/images/`）；未配置 Token 自动走 Agent 轻量解析（无需注册、按 IP 限频，≤10MB / ≤20 页 / 单文件，仅 Markdown，图片尽力缓存到本地），`MINERU_ALLOW_AGENT=false` 可禁用。HTML 表格转为管道表格（含合并单元格的按单元格展平并提示核对）。异步任务，单文档通常数十秒，默认等待上限 5 分钟。
  - **内置本地**：pdfjs 文本层 / mammoth，无外部依赖，不保留表格与图片。
  - 所选方式失败（未安装 / 超时 / 未配置 Token）时自动回退内置本地解析并在提示中注明原因，进入人工校正（在项目 PRD 在线页面编辑）。
- **本地 wiki 规模**：单次同步最多 200 个文件、单文件 16MB；检索一次最多加载 2000 个分块。超过时需要按知识库过滤或改用 FTS/向量预筛。
- **图片描述与图谱抽取**：都依赖当前激活模型；图片描述需要模型支持视觉（不支持时回退替代文本），图谱抽取需要模型能返回 JSON。两者都按批调用（图片 3 张/批、图谱 4 页/批），由前端循环推进，不是后台任务。
- **图谱检索**：当前只做 1 跳 local 扩展，没有 GraphRAG 的社区摘要 / global summary；图谱路径必须带 `evidence` 才会写入边。
- `sqlite-vec` 不可用时，向量通道为空，检索降级为关键词 bigram + wiki 链接/图谱；JSON embedding 不参与降级排序。
