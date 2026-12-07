# 测试用例智能生产平台 · Test Case Studio

![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522.19-339933?logo=node.js&logoColor=white)
![Next.js](https://img.shields.io/badge/Next.js-15-black?logo=next.js&logoColor=white)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)
![SQLite](https://img.shields.io/badge/SQLite-node%3Asqlite-003B57?logo=sqlite&logoColor=white)
![Pi SDK](https://img.shields.io/badge/Pi-Coding%20Agent%20SDK-E9573F)
![Topics](https://img.shields.io/badge/tags-llm%20%7C%20rag%20%7C%20ai--agent%20%7C%20qa%20%7C%20testing-2088FF)

基于 **Pi Coding Agent SDK + Next.js + SQLite（node:sqlite）** 的测试用例智能生产平台：以对话驱动工作流，覆盖「需求解析 → 澄清 → 拆解 → 知识库检索 → 测试点 → 用例 → 评审 → 确认」全流程，并配套项目 / 用例管理、知识库（RAG）与使用帮助

## 功能一览

- **用例生成**（`/production`）：对话驱动的工作流，阶段产出可编辑 / 锁定，需求支持三种输入方式
- **用例管理**（`/test-cases`）：筛选、编辑、重新生产、导出（选字段 + Excel/CSV）
- **项目管理**（`/projects`）：项目信息维护、PRD 在线编辑
- **知识库**（`/knowledge-base`）：一级目录 + 项目子库；本地 wiki 支持目录同步、图片描述、实体图谱与向量 + 关键词 + 链接 + 图谱混合检索
- **系统设置**（`/settings`）：模型服务、文档解析（MarkItDown / MinerU / 内置本地）、知识库、技能与任务流
- **使用说明**（`/help`）：文档站式三栏帮助

工作流各阶段由 Pi Skill 驱动，定义见 `skills/<name>/SKILL.md`；编排层在 `src/lib/agent/orchestrator.ts`。LLM 走 OpenAI 兼容接口，未配置 API Key 时使用内置本地规则引擎。

## 快速开始

要求 Node.js ≥ 22.19。

```bash
# 开发
npm install
cp .env.example .env      # 可选：填入 LLM_API_KEY 启用云端模型
npm run dev               # http://localhost:3000

# 一键启动（自动准备 Node 运行时与依赖，macOS / Linux / Windows）
bash start.sh             # Windows 双击 start.bat；生产模式加 --prod
```

首次启动自动建库并写入示例数据（`data/test-case-studio.db`），重置：`npm run db:reset`。

### 生产构建

```bash
bash build.sh             # 生产构建（默认，含类型检查、npm ci）
bash build.sh dev         # 测试/开发构建（跳过类型检查）
bash build.sh prod --clean --start   # 清理缓存 → 构建 → 启动服务
```

详见 `bash build.sh --help`。注意：构建前请先停止 dev server（`next dev` 与 `next build` 共用 `.next` 目录）。

## 环境变量

完整配置见 [.env.example](.env.example)，常用项：

| 变量 | 说明 |
|---|---|
| `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` | OpenAI 兼容接口地址 / 密钥（留空走本地规则引擎）/ 模型名 |
| `EMBEDDING_*` | 向量检索 Embedding 配置，留空用本地确定性哈希向量 |
| `APP_DB_PATH` | SQLite 路径，默认 `./data/test-case-studio.db` |
| `KB_LOCAL_ROOT` | 本地 wiki 根目录，默认 `./data/wiki` |

## 架构

```
Next.js(App Router)
 ├─ app/*            页面与 API 路由（/api/chat、/api/kb-chat 为 SSE 流）
 ├─ components/*     布局、UI、各页面客户端组件
 ├─ actions/*        Server Actions（CRUD）
 ├─ lib/db/*         node:sqlite 连接与 Schema
 ├─ lib/agent/*      LLM 提供方、Skill 注册、编排器、本地规则引擎
 └─ lib/knowledge.ts 混合检索与知识回流
skills/<name>/SKILL.md   Pi Skill 定义（阶段执行指令的唯一事实来源）
```
