// ai-knowledge-base 技能的自定义工具集。
// 只读：kb_list / kb_read / kb_search；写入：kb_propose_write / kb_propose_init。
// 写入按执行权限分流：变更前确认 → 待确认提案；完全访问 → 校验通过后立即落盘。
// 不注册 bash、edit、write 等内置工具，所有路径都被 Vault 沙箱约束。

import { existsSync, readFileSync } from "node:fs";
import { extname } from "node:path";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { all } from "../db";
import { DEFAULT_PERMISSION, type PermissionState } from "../permission-mode";
import { buildKbIndex, buildKbRules } from "./scaffold";
import { createKbProposal, type KbProposalRow } from "./chat-store";
import { applyKbProposalNow, type AppliedProposal } from "./proposals";
import { listImages } from "../knowledge-images";
import { searchKbImages, searchKnowledgeBase, type KbSearchHit } from "../knowledge";
import { extractMarkdownSection } from "../knowledge-wiki";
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
  /** 脚注引用收集（借鉴 Knowly 段落块编号）：[K编号] 在本轮回答内全局唯一，编号 → 原文可核对。 */
  citations?: KbCitationCollector;
}

/** 一条可核对的引用：编号 + 位置 + 喂给模型的精确原文（渲染端按编号取回，不靠模型转述）。 */
export interface KbCitation {
  n: number;
  key: string;
  kind: string;
  path: string;
  title?: string;
  headingPath: string[];
  text: string;
}

export interface KbCitationCollector {
  list: KbCitation[];
  /** 登记 kb_search 命中：把 key 重编为本轮全局唯一的 K 编号（多次检索不再重复 K1…），非图谱条目进清单。 */
  register(hits: KbSearchHit[]): void;
  /** 登记 vault 文件命中（Raw/ 回退或零索引），返回分配的全局编号。 */
  registerRaw(path: string, title: string, snippet: string): string;
}

export function createCitationCollector(): KbCitationCollector {
  const list: KbCitation[] = [];
  let counter = 0;
  return {
    list,
    register(hits) {
      for (const hit of hits) {
        counter += 1;
        hit.key = `K${counter}`;
        // 图谱条目没有可核对的原文，不进脚注清单（模型仍可在正文里提及）。
        if (hit.kind === "graph") continue;
        list.push({
          n: counter,
          key: hit.key,
          kind: hit.kind,
          path: hit.path,
          ...(hit.title ? { title: hit.title } : {}),
          headingPath: hit.headingPath,
          text: hit.text,
        });
      }
    },
    registerRaw(path, title, snippet) {
      counter += 1;
      const key = `K${counter}`;
      list.push({ n: counter, key, kind: "raw", path, headingPath: [], text: snippet });
      return key;
    },
  };
}

function textResult(text: string, details: Record<string, unknown> = {}) {
  return { content: [{ type: "text" as const, text }], details };
}

function formatBytes(size: number): string {
  return size >= 1024 ? `${(size / 1024).toFixed(1)}KB` : `${size}B`;
}

/**
 * kb_read 读的是磁盘原文，早期生成的页面里图片是 `../附件/<20位hash>.png` 相对路径；
 * 模型会把它自行拼成 `/api/files/...` 导致 404 破图。这里按 wiki_images 的 url
 * （uploads 侧 hash 以同一 20 位为前缀）替换为可直接访问的地址，新旧库都适用。
 */
function rewriteAttachmentUrls(kbId: string, text: string): string {
  if (!text.includes("附件/")) return text;
  let rows: Array<{ url: string }> = [];
  try {
    rows = all<{ url: string }>(`SELECT url FROM wiki_images WHERE kb_id = ?`, [kbId]);
  } catch {
    return text;
  }
  if (!rows.length) return text;
  let out = text;
  for (const row of rows) {
    const fileName = row.url.split("/").pop() ?? "";
    const hash = fileName.replace(/\.[a-z0-9]+$/i, "");
    if (hash.length < 16) continue;
    const stem = hash.slice(0, 20);
    const pattern = new RegExp(`(?:\\.\\./|Wiki/)?附件/${stem}[a-zA-Z0-9]*\\.[a-z0-9]+`, "gi");
    out = out.replace(pattern, row.url);
  }
  return out;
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
  return buildKbRules({ name: vault.kb.name, projectName: vault.kb.project_name });
}

function readmeTemplate(vault: KbVault): string {
  return buildKbIndex({
    name: vault.kb.name,
    projectName: vault.kb.project_name,
    description: vault.kb.description,
  });
}

/** 知识库检索片段的字符上限：20 条命中也不能把下游 prompt 撑爆，需要更多上下文让模型按小节读取。 */
const KB_SEARCH_SNIPPET_LIMIT = 360;

/** kb_search 的命中条目：编号 + 位置面包屑 + 片段，末尾给出可直接调用的小节读取方式。 */
function formatSearchHit(hit: KbSearchHit): string {
  const crumbs = hit.headingPath.length ? ` › ${hit.headingPath.join(" › ")}` : "";
  let head: string;
  if (hit.kind === "history_case" || hit.kind === "clarify") {
    head = `[${hit.key}] ${hit.kind === "history_case" ? "历史用例" : "澄清结论"} ${hit.path}（相关度 ${hit.relevance}）`;
  } else if (hit.kind === "graph") {
    head = `[${hit.key}] 知识图谱：${hit.graphPath ?? hit.path}（相关度 ${hit.relevance}）`;
  } else {
    head = `[${hit.key}] ${hit.path}${crumbs}（相关度 ${hit.relevance}）${hit.title ? `\n   页面标题：${hit.title}` : ""}`;
  }
  let body: string;
  if (hit.kind === "image_caption" || hit.kind === "image") {
    const image = hit.images?.[0];
    body = `${image ? `   图片：![${image.alt ?? "图片"}](${image.url})\n` : ""}   描述：${hit.text.replace(/^图片描述：/, "")}`;
  } else {
    body = `   片段：${hit.text}`;
  }
  const hint =
    hit.kind === "wiki" && hit.headingPath.length
      ? `\n   需要更多上下文：kb_read(path="${hit.path}", heading="${hit.headingPath[hit.headingPath.length - 1]}")`
      : "";
  return `${head}\n${body}${hint}`;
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
        const target = params.path ?? "";
        try {
          const entries = listVaultTree(vault, target, params.depth ?? 4);
          if (!entries.length) return textResult("（目录为空）", { count: 0 });
          const lines = entries.map((entry) =>
            entry.type === "dir" ? `[目录] ${entry.path}/` : `[文件] ${entry.path} (${formatBytes(entry.size ?? 0)})`,
          );
          return textResult(lines.join("\n"), { count: entries.length });
        } catch (err) {
          // 路径写错时直接回根目录清单：模型拿到可用路径即可纠正，避免连续盲试同一错误路径。
          const rootEntries = listVaultTree(vault, "", 2);
          const listing = rootEntries
            .map((entry) => (entry.type === "dir" ? `[目录] ${entry.path}/` : `[文件] ${entry.path}`))
            .join("\n");
          return textResult(
            `路径「${target || "/"}」不可用：${(err as Error).message}\n\n知识库根目录内容：\n${listing || "（空）"}\n\n请使用上面列出的相对路径。`,
            { count: rootEntries.length, error: true },
          );
        }
      },
    }),

    defineTool({
      name: "kb_read",
      label: "读取知识库文件",
      description:
        "读取知识库中的 Markdown / 文本文件。检索或写入前先读 CLAUDE.md（或 AGENTS.md）与 README.md；带 heading 时只返回该标题下的章节（kb_search 结果末尾给出了可直接使用的调用方式），节省上下文。",
      parameters: Type.Object({
        path: Type.String({ description: "相对知识库根目录的文件路径" }),
        max_chars: Type.Optional(Type.Number({ description: "最多返回的字符数，默认 48000", minimum: 500 })),
        heading: Type.Optional(Type.String({ description: "只读取该标题下的章节（取自 kb_search 结果的小节标题）；省略时读取全文" })),
      }),
      async execute(_id, params) {
        try {
          const heading = params.heading?.trim();
          // 按小节读取时先读全文再截取：目标章节可能在文件任意位置，不能先按 max_chars 截断
          const result = readVaultText(vault, params.path, heading ? 128 * 1024 : Math.min(params.max_chars ?? 48000, 120000));
          let content = result.content;
          let notice = result.truncated ? "\n\n（内容过长，已截断）" : "";
          let matchedHeading: string | undefined;
          if (heading) {
            const section = extractMarkdownSection(result.content, heading);
            if (section.matched) {
              matchedHeading = section.matchedHeading;
              content = section.text;
              notice = `\n\n（仅返回小节「${section.matchedHeading}」${section.headings.length > 1 ? `，全文共 ${section.headings.length} 个标题` : ""}）`;
            } else {
              // 未命中时回全文并附可用标题，让模型一次自纠错，而不是连续盲试
              const available = section.headings.slice(0, 60).join(" | ");
              notice = `\n\n（未找到标题「${heading}」的章节，已返回全文。可用标题：${available}${section.headings.length > 60 ? " …" : ""}）`;
            }
          }
          // 图片相对路径统一换成可访问 URL，避免模型自行拼接出 404 链接。
          content = rewriteAttachmentUrls(vault.kb.id, content);
          return textResult(`# ${result.path}\n\n${content}${notice}`, {
            path: result.path,
            size: result.size,
            truncated: result.truncated,
            heading: matchedHeading,
          });
        } catch (err) {
          // 与 kb_list 一致：读取失败时附上可用文件清单，模型无需再盲试路径。
          const files = listVaultTree(vault, "", 2)
            .filter((entry) => entry.type === "file")
            .map((entry) => `- ${entry.path}`);
          return textResult(
            `读取失败：${(err as Error).message}\n\n可读取的文件：\n${files.join("\n") || "（根目录暂无文本文件，可用 kb_list 查看子目录）"}\n\n请使用完整相对路径重新读取。`,
            { path: params.path, error: true },
          );
        }
      },
    }),

    defineTool({
      name: "kb_search",
      label: "检索知识库",
      description:
        "混合检索（语义 + 关键词 + 双链 + 图谱）知识库的分块索引，返回按相关度排序的命中：页面路径、小节标题、回填后的正文片段与 [K编号]。需要更多上下文时用 kb_read 传 heading 只读该小节。检索不到时不要编造。",
      parameters: Type.Object({
        query: Type.String({ description: "检索词：问题、模块名、场景或业务编号均可，可用空格分隔多个关键词" }),
        limit: Type.Optional(Type.Number({ description: "最多返回条数，默认 12", minimum: 1, maximum: 30 })),
      }),
      async execute(_id, params) {
        const query = params.query.trim();
        const limit = Math.min(Math.max(1, Math.floor(params.limit ?? 12)), 30);
        const { hits, indexed, synonyms } = await searchKnowledgeBase(vault.kb.id, query, {
          topK: limit,
          snippetLimit: KB_SEARCH_SNIPPET_LIMIT,
        });
        // Raw/ 原始素材不参与分块索引（对话上传的归档件在生成模块页之前只在这里可查）：
        // 已有分块时把文件扫描限定在 Raw/ 路径补在末尾；库尚未同步（零分块）时整体回退文件扫描。
        const seen = new Set(hits.map((hit) => hit.path.replace(/\.md$/i, "")));
        const fileHits = searchVault(vault, query, limit)
          .filter((hit) => (indexed ? hit.path.startsWith(`${KB_RAW_DIR}/`) : true))
          .filter((hit) => !seen.has(hit.path.replace(/\.md$/i, "")));
        const total = hits.length + fileHits.length;
        if (!total) {
          return textResult(
            `未在「${vault.kb.name}」中检索到与「${query}」相关的内容。\n可以换用同义词、模块名或更短的关键词；仍无结果时说明库内暂无相关内容。`,
            { count: 0, indexed },
          );
        }
        // [K编号] 重编为本轮全局唯一：条目展示编号不随多次检索重复（回答引用仍用 [[页面#小节]] 内联写法）
        session.citations?.register(hits);
        const synonymNote = synonyms?.length ? `同义映射（查询写法 = 库内写法）：${synonyms.map((s) => `[${s}]`).join(" ")}\n` : "";
        const lines = [
          `命中 ${total} 条（按相关度排序；回答中引用来源时写成 [[页面路径#小节标题]]，路径与小节标题原样取自条目，写在同一行内）：${synonymNote ? `\n${synonymNote}` : ""}`,
          ...hits.map(formatSearchHit),
          ...fileHits.map((hit) => {
            const key = session.citations?.registerRaw(hit.path, hit.title, hit.snippet) ?? `K?`;
            return [`[${key}] ${hit.path} · ${hit.title}（原始素材，相关度 ${hit.score}）`, `   片段：${hit.snippet}`].join("\n");
          }),
        ];
        return textResult(lines.join("\n\n"), {
          count: total,
          indexed,
          hits,
          files: fileHits.map((hit) => ({ path: hit.path, title: hit.title, score: hit.score })),
        });
      },
    }),

    defineTool({
      name: "kb_images",
      label: "检索知识库图片",
      description:
        "按关键词检索知识库已索引的图片（含图片描述），返回可直接嵌入回答的 Markdown 图片语法与来源页面。回答涉及库内已有的界面图 / 原型图 / 配图时使用；流程、状态流转类问题直接用 Mermaid 画图，不必找图片。",
      parameters: Type.Object({
        query: Type.Optional(Type.String({ description: "关键词，可匹配图片描述、文件名或来源页面；留空列出全部" })),
        limit: Type.Optional(Type.Number({ description: "最多返回条数，默认 8", minimum: 1, maximum: 24 })),
      }),
      async execute(_id, params) {
        const query = params.query?.trim();
        // 带查询时先走描述分块的混合排序：视觉描述是自然语言，bigram 比子串匹配稳得多
        if (query) {
          const ranked = await searchKbImages(vault.kb.id, query, params.limit ?? 8);
          if (ranked.length) {
            const lines = ranked.map((hit) => {
              const alt = (hit.caption ?? hit.alt ?? hit.page).replace(/[[\]\n]/g, " ").slice(0, 60);
              return [
                `${hit.page}`,
                `   ![${alt}](${hit.url})`,
                hit.caption ? `   描述：${hit.caption.slice(0, 120)}` : null,
              ]
                .filter(Boolean)
                .join("\n");
            });
            return textResult(
              [`命中 ${ranked.length} 张图片（按相关度排序；下面的图片写法请原样嵌入回答，不要改写）：`, ...lines].join("\n\n"),
              { count: ranked.length, hits: ranked },
            );
          }
        }
        // 无查询或描述分块零命中：回退 alt / 描述 / 来源的子串匹配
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
          [`命中 ${matched.length} 张图片（下面的图片写法请原样嵌入回答，不要改写）：`, ...lines].join("\n\n"),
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
            ].join("、")}（相关文档、测试相关等分类按需创建）。`,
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
