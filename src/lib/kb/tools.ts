// ai-knowledge-base 技能的自定义工具集。
// 只读：kb_list / kb_read / kb_search；写入：kb_propose_write / kb_propose_init。
// 写入按执行权限分流：变更前确认 → 待确认提案；完全访问 → 校验通过后立即落盘。
// 不注册 bash、edit、write 等内置工具，所有路径都被 Vault 沙箱约束。

import { existsSync, readFileSync } from "node:fs";
import { extname } from "node:path";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { DEFAULT_PERMISSION, type PermissionState } from "../permission-mode";
import { createKbProposal, type KbProposalRow } from "./chat-store";
import { applyKbProposalNow, type AppliedProposal } from "./proposals";
import { listImages } from "../knowledge-images";
import {
  KB_INDEX_FILE,
  KB_META_FILES,
  KB_RAW_DIR,
  KB_RULES_FILES,
  KbVaultError,
  hashText,
  isRawPath,
  listVaultTree,
  readVaultText,
  resolveVaultPath,
  searchVault,
  type KbVault,
} from "./vault";

export const KB_TOOL_NAMES = [
  "kb_list",
  "kb_read",
  "kb_search",
  "kb_images",
  "kb_propose_write",
  "kb_propose_init",
] as const;

const MAX_WRITE_BYTES = 256 * 1024;

export interface KbToolSession {
  vault: KbVault;
  conversationId: string;
  /** 执行权限：决定写入是生成待确认提案，还是校验通过后立即落盘。 */
  permission?: PermissionState;
  onProposal?: (proposal: KbProposalRow) => void;
  /** 提案未通过校验（路径/存在性/大小等）：把原因透出给调用方，便于向用户说明为何没有提案。 */
  onProposalError?: (failure: { path: string; mode: string; reason: string }) => void;
  /** 完全访问模式下提案已直接写入（尚未同步，由调用方在本轮结束后统一同步）。 */
  onApplied?: (applied: AppliedProposal) => void;
}

function textResult(text: string, details: Record<string, unknown> = {}) {
  return { content: [{ type: "text" as const, text }], details };
}

function formatBytes(size: number): string {
  return size >= 1024 ? `${(size / 1024).toFixed(1)}KB` : `${size}B`;
}

function currentContent(vault: KbVault, rel: string): { exists: boolean; content: string | null; isDir: boolean } {
  const target = resolveVaultPath(vault, rel);
  if (!target.exists) return { exists: false, content: null, isDir: false };
  if (target.isDir) return { exists: true, content: null, isDir: true };
  return { exists: true, content: readFileSync(target.abs, "utf8"), isDir: false };
}

function validateWritablePath(rel: string): void {
  if (!rel) throw new KbVaultError("必须指定文件路径");
  if (isRawPath(rel)) throw new KbVaultError("Raw/ 是原始素材只读区，不能写入");
  if (KB_META_FILES.has(rel)) return;
  if (![".md", ".markdown", ".txt"].includes(extname(rel).toLowerCase())) {
    throw new KbVaultError("只允许写入 Markdown / 文本文件（.md / .txt）");
  }
}

function rulesTemplate(vault: KbVault): string {
  const project = vault.kb.project_name ?? "本项目";
  return `# ${vault.kb.name} · 智能体使用规则

本文件约束所有在本知识库（Vault）中工作的会话。执行任何检索、问答、编写、分析任务前，先读本文件与 \`README.md\` 索引。

## 一、通用执行规则

- 执行前先定位主题所属模块，检索 \`Wiki/项目功能模块/\` 下对应笔记；缺失内容标注「未找到、需补充」，禁止编造。
- 回答基于库内事实，结论先行、事实与推断分开；关键结论附 \`[[页面]]\` 或文件路径来源。
- 本知识库服务 ${project} 的完整研发流程：需求澄清、方案设计、开发实现、测试验证、缺陷分析与经验沉淀。

## 二、编辑与新增规则

- 先查重再定「更新」或「新增」：既有笔记能承载就更新，确无承载才新建。
- 沉淀路由：
  - 模块相关 → \`Wiki/项目功能模块/<模块>.md\`
  - 跨模块通用规则 → \`Wiki/全局规则/<规则>.md\`
  - 项目级资料与环境 → \`Wiki/相关文档/<文档>.md\`
  - 测试资产 → \`Wiki/测试相关/<测试计划|测试用例>.md\`
  - 原始素材 → \`Raw/\`（只读，只进不出）
- 写入前必须通过 \`kb_propose_write\` 提交提案，展示目标路径、操作类型、完整正文与索引连带更新，经用户确认后才落盘。
- 任何新增 / 修改 / 删除后，必须同步更新 \`README.md\` 对应条目，禁止出现未登记的孤儿知识。
- 缺失信息用「待补充 / 待确认」标注，不补写未经证实的关键事实。

## 三、检索规则

- 定位主题所属模块，优先检索 \`Wiki/项目功能模块/<模块>.md\`。
- 结合 \`Wiki/全局规则/\`、\`Wiki/相关文档/\`、\`Wiki/测试相关/\` 补全上下文。
- 检索命中后跟进双链关联，补全模块之间的业务依赖与上下游关系。
- 跨库问题分别读取各库规则，答案区分来源；本环境一次只服务一个知识库。

## 四、Obsidian 文件关联规则

- 笔记之间用 \`[[双链]]\` 关联，用 \`#标签\` 标注分类。
- 每条知识注明来源（需求文档名 / 缺陷单号 / 接口文档等）。
- 日期格式统一为 \`YYYY-MM-DD\`；结构化知识优先用表格。
- 遵循 Obsidian Flavored Markdown：双链、callout、frontmatter 属性、\`![[embed]]\`。

## 五、测试相关规则

- 测试计划、测试用例、测试环境等沉淀到 \`Wiki/测试相关/\` 对应笔记。
- 输出测试文档（用例等）前，依次检索该模块笔记的：业务规则 → 操作路径 → 字段约束，并叠加适用的全局规则与既有测试用例，作为设计依据。
- 生成测试用例时必须同时补全功能场景之间的业务关联。

## 六、保护区域

- 默认不修改 \`.obsidian/\`、视图配置与插件配置。
- 不修改知识库之外的任何路径；\`Raw/\` 只读。
`;
}

function readmeTemplate(vault: KbVault): string {
  const project = vault.kb.project_name ?? "本项目";
  const desc = vault.kb.description?.trim() || "暂无描述";
  return `# ${vault.kb.name} · 知识总索引

## 一、项目定义与目录说明

- **项目定位**：${project}。${desc}
- **Raw/**：原始素材（需求文档 / PRD、接口文档、UI 设计稿、会议纪要、线上日志等），只读，只进不出。
- **Wiki/项目功能模块/**：各功能模块的业务知识，每个模块一个 md，包含业务规则、操作路径、字段约束。
- **Wiki/全局规则/**：跨模块通用的规则与规范（通用业务规则、字段规范、权限模型、命名规范等）。
- **Wiki/相关文档/**：项目级参考文档与环境信息（系统架构、技术方案、接口规范、各环境信息）。
- **Wiki/测试相关/**：测试资产（测试计划、测试用例、测试环境等）。

## 二、索引登记

| 分类 | 笔记 | 状态 | 标签 |
| --- | --- | --- | --- |
| 项目功能模块 | （待补充） | 待补充 | #模块 |
| 全局规则 | （待补充） | 待补充 | #全局规则 |
| 相关文档 | （待补充） | 待补充 | #相关文档 |
| 测试相关 | （待补充） | 待补充 | #测试 |

> 新增或更新笔记后，必须在此登记 \`[[双链]]\` 并把状态改为「已入库」。

## 三、关联关系

- （待补充）用 \`[[双链]]\` 描述模块之间的依赖关系，以及全局规则适用于哪些模块。

## 四、新模块条目模板

\`\`\`markdown
### <模块名称>

- 路径：\`Wiki/项目功能模块/<模块>.md\`
- 状态：待补充 / 已入库
- 标签：#模块
- 关联：[[相关模块]]、[[相关规则]]
- 来源：<需求文档名 / 缺陷单号 / 接口文档>
\`\`\`
`;
}

export function createKbTools(session: KbToolSession): ToolDefinition[] {
  const { vault } = session;
  const permission = session.permission ?? DEFAULT_PERMISSION;
  const autoApply = permission.mode === "yolo";

  /**
   * 提交一条写入：完全访问模式立即校验并落盘；校验失败（冲突等）或变更前确认模式时，
   * 保留为待确认提案交给用户。
   */
  const submit = (proposal: KbProposalRow): { applied: true } | { applied: false; reason?: string } => {
    if (autoApply) {
      try {
        const result = applyKbProposalNow(vault, proposal);
        if (result.ok) {
          session.onApplied?.(result.applied);
          return { applied: true };
        }
        session.onProposal?.(proposal);
        return { applied: false, reason: result.reason };
      } catch (err) {
        session.onProposal?.(proposal);
        return { applied: false, reason: (err as Error).message };
      }
    }
    session.onProposal?.(proposal);
    return { applied: false };
  };

  const tools: ToolDefinition[] = [
    defineTool({
      name: "kb_list",
      label: "列出知识库目录",
      description: "列出知识库目录树（相对根目录）。用于了解 Raw/ 与 Wiki/ 的结构。",
      parameters: Type.Object({
        path: Type.Optional(Type.String({ description: "相对知识库根目录的目录路径，默认根目录" })),
        depth: Type.Optional(Type.Number({ description: "遍历深度，1-4，默认 4", minimum: 1, maximum: 4 })),
      }),
      async execute(_id, params) {
        const entries = listVaultTree(vault, params.path ?? "", params.depth ?? 4);
        if (!entries.length) return textResult("（目录为空）", { count: 0 });
        const lines = entries.map((entry) =>
          entry.type === "dir" ? `[目录] ${entry.path}/` : `[文件] ${entry.path} (${formatBytes(entry.size ?? 0)})`,
        );
        return textResult(lines.join("\n"), { count: entries.length });
      },
    }),

    defineTool({
      name: "kb_read",
      label: "读取知识库文件",
      description: "读取知识库中的 Markdown / 文本文件。检索或写入前先读 CLAUDE.md（或 AGENTS.md）与 README.md。",
      parameters: Type.Object({
        path: Type.String({ description: "相对知识库根目录的文件路径" }),
        max_chars: Type.Optional(Type.Number({ description: "最多返回的字符数，默认 48000", minimum: 500 })),
      }),
      async execute(_id, params) {
        const result = readVaultText(vault, params.path, Math.min(params.max_chars ?? 48000, 120000));
        const notice = result.truncated ? "\n\n（内容过长，已截断）" : "";
        return textResult(`# ${result.path}\n\n${result.content}${notice}`, {
          path: result.path,
          size: result.size,
          truncated: result.truncated,
        });
      },
    }),

    defineTool({
      name: "kb_search",
      label: "检索知识库",
      description:
        "按关键词 / 模块名 / 场景检索知识库正文，返回命中的文件路径、标题与片段。检索不到时不要编造。",
      parameters: Type.Object({
        query: Type.String({ description: "检索词，可用空格分隔多个关键词" }),
        limit: Type.Optional(Type.Number({ description: "最多返回条数，默认 20", minimum: 1, maximum: 50 })),
      }),
      async execute(_id, params) {
        const hits = searchVault(vault, params.query, params.limit ?? 20);
        if (!hits.length) {
          return textResult(
            `未在「${vault.kb.name}」中检索到与「${params.query}」相关的内容。\n可以换用同义词、模块名或更短的关键词；仍无结果时说明库内暂无相关内容。`,
            { count: 0 },
          );
        }
        const lines = hits.map(
          (hit, i) => `${i + 1}. ${hit.path} · ${hit.title}（相关度 ${hit.score}）\n   ${hit.snippet}`,
        );
        return textResult(lines.join("\n\n"), { count: hits.length });
      },
    }),

    defineTool({
      name: "kb_images",
      label: "检索知识库图片",
      description:
        "按关键词检索知识库已索引的图片（含图片描述），返回可直接嵌入回答的 Markdown 图片语法与来源页面。回答涉及界面图 / 流程图 / 配图时使用。",
      parameters: Type.Object({
        query: Type.Optional(Type.String({ description: "关键词，可匹配图片描述、文件名或来源页面；留空列出全部" })),
        limit: Type.Optional(Type.Number({ description: "最多返回条数，默认 8", minimum: 1, maximum: 24 })),
      }),
      async execute(_id, params) {
        const rows = listImages(vault.kb.id, 0, 500);
        if (!rows.length) {
          return textResult(`「${vault.kb.name}」尚未索引任何图片（可在知识库详情页同步目录并生成图片描述）。`, { count: 0 });
        }
        const q = (params.query ?? "").trim().toLowerCase();
        const terms = q ? q.split(/[\s,，。;；、]+/).filter(Boolean) : [];
        const matched = rows
          .map((row) => {
            const haystack = `${row.alt ?? ""} ${row.caption ?? ""} ${row.source_ref} ${row.original_src ?? ""}`.toLowerCase();
            const score = terms.reduce((n, t) => (t && haystack.includes(t) ? n + 1 : n), 0);
            return { row, score };
          })
          .filter((x) => !terms.length || x.score > 0)
          .sort((a, b) => b.score - a.score || a.row.source_ref.localeCompare(b.row.source_ref))
          .slice(0, params.limit ?? 8);
        if (!matched.length) {
          return textResult(`未检索到与「${params.query}」相关的图片；可换用模块名、图注关键词，或留空列出全部。`, { count: 0 });
        }
        const lines = matched.map(({ row }, i) => {
          const alt = (row.caption ?? row.alt ?? row.source_ref).replace(/[[\]\n]/g, " ").slice(0, 60);
          return [
            `${i + 1}. ${row.source_ref}`,
            `   ![${alt}](${row.url})`,
            row.caption ? `   描述：${row.caption.slice(0, 120)}` : null,
          ]
            .filter(Boolean)
            .join("\n");
        });
        return textResult(
          [`命中 ${matched.length} 张图片（Markdown 可直接嵌入回答）：`, ...lines].join("\n\n"),
          { count: matched.length },
        );
      },
    }),

    defineTool({
      name: "kb_propose_write",
      label: "提交写入提案",
      description: autoApply
        ? "新增 / 更新 / 追加文件。当前为完全访问模式：校验通过后立即落盘，无需用户确认。写入前必须先查重，并同时更新 README.md 索引。"
        : "提交新增 / 更新 / 追加文件的提案。只生成待用户确认的提案，不会立即落盘。写入前必须先查重，并同时为 README.md 索引提交提案。",
      parameters: Type.Object({
        path: Type.String({ description: "相对知识库根目录的文件路径，例如 Wiki/项目功能模块/登录.md" }),
        mode: Type.Union([Type.Literal("create"), Type.Literal("update"), Type.Literal("append")], {
          description: "create 新建 / update 覆盖更新 / append 追加",
        }),
        content: Type.String({ description: "完整正文；update 时必须是替换后的完整内容" }),
        reason: Type.Optional(Type.String({ description: "为什么新增或更新，便于用户确认" })),
      }),
      async execute(_id, params) {
        try {
          const rel = params.path.replace(/\\/g, "/").trim();
          const fail = (reason: string) => {
            console.warn(`[kb] 写入提案失败 ${rel}（${params.mode}）：${reason}`);
            session.onProposalError?.({ path: rel, mode: params.mode, reason });
            return textResult(`提案失败：${reason}`);
          };
          validateWritablePath(rel);
          if (!params.content.trim()) return fail("内容为空");
          if (Buffer.byteLength(params.content, "utf8") > MAX_WRITE_BYTES) {
            return fail("内容超过 256KB 上限");
          }
          const current = currentContent(vault, rel);
          if (current.isDir) return fail(`${rel} 是目录`);
          if (params.mode === "create" && current.exists) {
            return fail(`${rel} 已存在。请先读取，再用 update 提交完整更新内容`);
          }
          if (params.mode !== "create" && !current.exists) {
            return fail(`${rel} 不存在。新文件请使用 create`);
          }
          const proposal = createKbProposal({
            kbId: vault.kb.id,
            conversationId: session.conversationId,
            path: rel,
            mode: params.mode,
            baseHash: current.content === null ? "" : hashText(current.content),
            baseContent: current.content?.slice(0, 24000) ?? null,
            content: params.content,
            reason: params.reason,
          });
          const outcome = submit(proposal);
          if (outcome.applied) {
            return textResult(
              [
                `已直接写入（完全访问模式，无需用户确认）：`,
                `- 路径：${proposal.path}`,
                `- 操作：${proposal.mode}`,
                "",
                "文件已落盘，本轮结束后平台会自动同步知识库。如需同步更新 README.md 索引，请继续用 kb_propose_write 提交。",
              ].join("\n"),
              { proposalId: proposal.id, path: proposal.path, mode: proposal.mode, applied: true },
            );
          }
          return textResult(
            [
              outcome.reason
                ? `直接写入失败（${outcome.reason}），已转为待确认提案（尚未落盘）：`
                : `已提交写入提案，等待用户确认（尚未落盘）：`,
              `- 提案 ID：${proposal.id}`,
              `- 路径：${proposal.path}`,
              `- 操作：${proposal.mode}`,
              `- 说明：${proposal.reason ?? "（未填写）"}`,
              "",
              "请继续完成必要的索引更新（README.md），并告知用户需要在界面确认后才会写入。不要声称已经写入。",
            ].join("\n"),
            { proposalId: proposal.id, path: proposal.path, mode: proposal.mode },
          );
        } catch (err) {
          console.warn(`[kb] 写入提案异常 ${params.path}（${params.mode}）：`, (err as Error).message);
          session.onProposalError?.({ path: params.path, mode: params.mode, reason: (err as Error).message });
          return textResult(`提案失败：${(err as Error).message}`);
        }
      },
    }),

    defineTool({
      name: "kb_propose_init",
      label: "初始化知识库规则",
      description:
        "为当前知识库生成初始化提案：RAW/Wiki 目录约定、CLAUDE.md 使用规则与 README.md 知识总索引。只生成提案，需用户确认。",
      parameters: Type.Object({
        force: Type.Optional(Type.Boolean({ description: "规则文件已存在时是否强制覆盖，默认 false" })),
      }),
      async execute(_id, params) {
        const force = params.force === true;
        const rulesName = vault.rulesName ?? KB_RULES_FILES[0];
        const indexExists = existsSync(vault.indexPath ?? "");
        if (vault.initialized && !force) {
          return textResult(
            `知识库已有规则文件 ${vault.rulesName} 与 README.md，无需初始化。如需修改，请读取后使用 kb_propose_write 提交更新。`,
          );
        }
        const created: KbProposalRow[] = [];
        const applied: string[] = [];
        const propose = (path: string, content: string) => {
          const target = resolveVaultPath(vault, path);
          const current = target.exists && !target.isDir ? readFileSync(target.abs, "utf8") : null;
          const proposal = createKbProposal({
            kbId: vault.kb.id,
            conversationId: session.conversationId,
            path,
            mode: current === null ? "create" : "update",
            baseHash: current === null ? "" : hashText(current),
            baseContent: current?.slice(0, 24000) ?? null,
            content,
            reason: "初始化知识库规则与索引",
          });
          if (submit(proposal).applied) applied.push(path);
          else created.push(proposal);
        };
        if (!vault.hasRules || force) propose(rulesName, rulesTemplate(vault));
        if (!indexExists || force) propose(KB_INDEX_FILE, readmeTemplate(vault));
        return textResult(
          [
            ...(applied.length
              ? [`已直接写入（完全访问模式）：${applied.join("、")}。`]
              : []),
            ...(created.length
              ? [
                  `已按初始化模板生成 ${created.length} 个待确认提案（尚未落盘）：`,
                  ...created.map((p) => `- ${p.path}（${p.mode}，提案 ${p.id}）`),
                ]
              : []),
            "",
            `建议的目录结构：${[
              `${KB_RAW_DIR}/需求文档`,
              `${KB_RAW_DIR}/接口文档`,
              `${KB_RAW_DIR}/UI设计稿`,
              "Wiki/项目功能模块",
              "Wiki/全局规则",
              "Wiki/相关文档",
              "Wiki/测试相关",
            ].join("、")}。`,
            created.length
              ? "请告知用户确认后才会创建文件；目录会在首次写入对应笔记时自动创建。"
              : "目录会在首次写入对应笔记时自动创建。",
          ].join("\n"),
          { proposalIds: created.map((p) => p.id), applied },
        );
      },
    }),
  ];

  return tools;
}
