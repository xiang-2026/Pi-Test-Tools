// 新建知识库的初始化编排：把「复制完文件」之后的全流程串起来，避免只做了目录同步。
//
// 阶段（与产品预期一致）：
// 1. scaffold：调用 ai-knowledge-base 技能生成 CLAUDE.md / README.md（失败或无模型时用本地模板兜底）；
// 2. split：目录同步，按标题层级拆分 Wiki 页面与 400 字检索块，并提取图片；
// 3. caption：逐批生成图片描述（视觉模型不可用时回退 alt / 文件名）；
// 4. graph：逐批抽取实体关系并重建知识图谱。
//
// 图谱/描述都依赖模型，失败不会阻断知识库创建，统一收集到 warnings 返回给调用方。

import { getLlmConfig } from "./agent/provider";
import { runKbAgent } from "./kb/agent";
import { ensureKbScaffold } from "./kb/scaffold";
import { resolveKbVault } from "./kb/vault";
import { ensureVaultSkeleton } from "./kb/skeleton";
import { parseSourceToWiki, type WikiParseReport } from "./kb/source-parse";
import { newId } from "./db";
import { captionImagesBatch } from "./knowledge-image-caption";
import { imageCaptionStats } from "./knowledge-images";
import { extractGraphBatch } from "./knowledge-graph-extract";
import { graphSourceCount, knowledgeGraphStats } from "./knowledge-graph";
import { listWikiPages } from "./knowledge-wiki";
import { syncKnowledgeBaseFromPath, type WikiSyncResult } from "./knowledge-sync";

export type KbBootstrapPhase = "copy" | "skeleton" | "scaffold" | "parse" | "split" | "caption" | "graph" | "index" | "done";

export interface KbBootstrapProgress {
  phase: KbBootstrapPhase;
  label: string;
  done?: number;
  total?: number;
  detail?: string;
}

export interface KbBootstrapReport {
  via: "skill" | "template" | "existing";
  scaffold: { rulesFile: string | null; rulesCreated: boolean; indexCreated: boolean; indexRefreshed: boolean };
  /** 目录骨架创建结果（Raw/Wiki 子目录）。 */
  skeleton: { created: number; errors: number };
  /** 源目录解析结果：按模块生成的 Wiki 页面。 */
  wiki: {
    configured: boolean;
    scanned: number;
    groups: number;
    pages: number;
    /** 挂载到模块页的独立图片数（原型图 / 设计稿等）。 */
    images: number;
    skipped: number;
    errors: number;
    errorSamples: Array<{ group: string; error: string }>;
  };
  sync: WikiSyncResult;
  /** 知识页面数（不含 CLAUDE.md / AGENTS.md / README.md 三份元文件）。 */
  contentPages: number;
  captions: {
    configured: boolean;
    total: number;
    captioned: number;
    fallback: number;
    errors: number;
    errorSamples: Array<{ url: string; error: string }>;
    skippedReason?: string;
  };
  graph: {
    configured: boolean;
    pages: number;
    nodes: number;
    edges: number;
    errors: number;
    errorSamples: Array<{ page: string; error: string }>;
    skippedReason?: string;
  };
  warnings: string[];
}

export const KB_BOOTSTRAP_PROMPT = [
  "请按 ai-knowledge-base 的初始化模板，为当前知识库生成 CLAUDE.md 与 README.md 规则与索引，并给出目录结构建议。",
  "约束：只初始化规则与索引，不要改写、移动、删除任何已有文档，不要创建业务笔记，不要输出与初始化无关的内容。",
  "完成后直接给出简短结论，不要反问。",
].join("\n");

function errorText(err: unknown): string {
  return (err as Error)?.message || String(err) || "未知错误";
}

/**
 * 执行知识库初始化。调用方负责先完成「复制目录 + 建知识库记录」。
 * 任一阶段失败都不抛出（创建本身已成功），通过 warnings 告知用户。
 */
export async function bootstrapKnowledgeBase(
  kbId: string,
  options: { force?: boolean; sourceDir?: string; onProgress?: (event: KbBootstrapProgress) => void } = {},
): Promise<KbBootstrapReport> {
  const emit = options.onProgress ?? (() => {});
  const warnings: string[] = [];
  const configured = getLlmConfig().configured;

  let vault = resolveKbVault(kbId, { create: true });
  if (!vault) throw new Error("知识库未绑定可写入的本地目录，无法初始化");

  // ---------- 0. 目录骨架：Raw 分类目录 + Wiki 分类目录 ----------
  // 原文不再复制进库，Raw 在初始化场景保持为空；Wiki 由后续解析阶段写入。
  emit({ phase: "skeleton", label: "正在创建知识库目录骨架" });
  const skeleton = ensureVaultSkeleton(vault);
  if (skeleton.errors.length) {
    warnings.push(`${skeleton.errors.length} 个目录创建失败，可在详情页手动补齐。`);
  }

  // ---------- 1. 规则与索引：优先调用技能，失败回退模板 ----------
  let via: KbBootstrapReport["via"] = vault.initialized ? "existing" : "template";
  if (!vault.initialized) {
    emit({ phase: "scaffold", label: "正在调用 ai-knowledge-base 初始化规则与索引" });
    if (configured) {
      try {
        await runKbAgent({
          vault,
          conversationId: newId("kbboot"),
          message: KB_BOOTSTRAP_PROMPT,
          history: [],
          permission: { mode: "yolo" },
          callbacks: {
            onTool: (event) => {
              if (event.phase === "start") {
                emit({ phase: "scaffold", label: "正在初始化规则与索引", detail: event.name });
              }
            },
          },
        });
        const after = resolveKbVault(kbId, { create: true });
        if (after?.initialized) {
          via = "skill";
        } else {
          via = "template";
          warnings.push("规则索引技能未生成完整文件，已使用本地模板补齐。");
        }
        vault = after ?? vault;
      } catch (err) {
        via = "template";
        warnings.push(`规则索引技能初始化失败，已使用本地模板：${errorText(err)}`);
      }
      vault = resolveKbVault(kbId, { create: true }) ?? vault;
    } else {
      warnings.push("未配置模型，规则与索引使用本地模板初始化。");
    }
  }

  // 技能可能只创建了其中一份，这里补齐；首轮索引先写占位，拆分完成后会用真实页面刷新。
  let scaffold = ensureKbScaffold(vault, []);
  if (via !== "skill" && (scaffold.rulesCreated || scaffold.indexCreated)) via = "template";

  // ---------- 1.5 源目录解析：按模块生成 Wiki 页面 ----------
  // 只读源目录，不复制原文；生成的模块页写入 Wiki/项目功能模块，随后由目录同步进入检索。
  let wiki: WikiParseReport = { configured, scanned: 0, groups: 0, pages: [], images: 0, skipped: [], errors: [] };
  if (options.sourceDir) {
    if (!configured) {
      warnings.push("未配置模型，源目录内容未生成 Wiki 页面；配置模型后可重新初始化。");
      emit({ phase: "parse", label: "未配置模型，跳过 Wiki 生成", done: 0, total: 0 });
    } else {
      emit({ phase: "parse", label: "正在解析原文并生成 Wiki 模块页", done: 0, total: 0 });
      wiki = await parseSourceToWiki(vault, options.sourceDir, {
        onProgress: (done, total, group) =>
          emit({ phase: "parse", label: `正在生成模块页：${group}`, done, total }),
      });
      if (!wiki.groups) warnings.push("源目录未发现可解析的文档，Wiki 未生成内容。");
      if (wiki.errors.length) {
        warnings.push(`${wiki.errors.length} 个模块生成失败（${wiki.errors[0].error}），可在详情页重试。`);
      }
      if (wiki.skipped.length) {
        warnings.push(`${wiki.skipped.length} 个模块被跳过（同名页面由人工维护或内容为空）。`);
      }
    }
  }

  // ---------- 2. 目录同步：拆分页面 / 检索块，提取图片 ----------
  emit({ phase: "split", label: "正在解析文档并拆分页面与检索块" });
  const sync = await syncKnowledgeBaseFromPath(kbId, { force: options.force, skipAutoHooks: true });
  if (sync.errors.length) {
    warnings.push(`${sync.errors.length} 个文件解析失败，可在知识库详情页重试同步。`);
  }
  if (sync.skipped.length) {
    // 未变化 / 超限 / 解析为空都会进入 skipped，属于提示信息，不当作失败。
    emit({ phase: "split", label: "目录同步完成", detail: `跳过 ${sync.skipped.length} 项` });
  }

  // 用同步后的真实页面刷新平台生成的 README 索引。
  emit({ phase: "index", label: "正在刷新知识总索引" });
  const pages = listWikiPages(kbId);
  const contentPages = pages.filter(
    (page) => !["CLAUDE.md", "AGENTS.md", "README.md"].includes(page.path.replace(/\\/g, "/")),
  ).length;
  const vaultForIndex = resolveKbVault(kbId, { create: true });
  if (vaultForIndex) {
    const refreshed = ensureKbScaffold(vaultForIndex, pages);
    scaffold = {
      ...scaffold,
      ...refreshed,
      rulesCreated: scaffold.rulesCreated || refreshed.rulesCreated,
      indexCreated: scaffold.indexCreated || refreshed.indexCreated,
    };
  }

  // ---------- 3. 图片描述 ----------
  const imageStats = imageCaptionStats(kbId);
  const captions: KbBootstrapReport["captions"] = {
    configured,
    total: imageStats.images,
    captioned: imageStats.captioned,
    fallback: 0,
    errors: 0,
    errorSamples: [],
  };
  if (!imageStats.images) {
    emit({ phase: "caption", label: "未发现图片，跳过图片描述", done: 0, total: 0 });
  } else if (!configured) {
    captions.skippedReason = "未配置模型，跳过图片描述";
    warnings.push("未配置模型，图片已入库但未生成描述。");
    emit({ phase: "caption", label: "未配置模型，跳过图片描述", done: 0, total: imageStats.images });
  } else {
    emit({ phase: "caption", label: "正在生成图片描述", done: 0, total: imageStats.images });
    let offset = 0;
    for (let guard = 0; guard < 500; guard += 1) {
      const batch = await captionImagesBatch(kbId, offset, 3);
      if (!batch.configured) {
        captions.skippedReason = "未配置模型，跳过图片描述";
        break;
      }
      captions.fallback += batch.fallback;
      captions.errors += batch.errors.length;
      for (const item of batch.errors) {
        if (captions.errorSamples.length < 3) captions.errorSamples.push(item);
      }
      emit({ phase: "caption", label: "正在生成图片描述", done: batch.done, total: batch.total });
      if (batch.finished || batch.done <= offset) break;
      offset = batch.done;
    }
    const finalStats = imageCaptionStats(kbId);
    captions.captioned = finalStats.captioned;
    if (captions.errors) {
      warnings.push(
        `${captions.errors} 张图片描述生成失败，已回退替代文本${captions.errorSamples[0] ? `（${captions.errorSamples[0].error}）` : ""}。`,
      );
    }
    if (captions.fallback) {
      warnings.push(`${captions.fallback} 张图片使用替代文本（视觉模型不可用或调用失败）。`);
    }
  }

  // ---------- 4. 知识图谱 ----------
  const graphPages = graphSourceCount(kbId);
  const graphStats = knowledgeGraphStats(kbId);
  const graph: KbBootstrapReport["graph"] = {
    configured,
    pages: graphPages,
    nodes: graphStats.nodes,
    edges: graphStats.edges,
    errors: 0,
    errorSamples: [],
  };
  if (!graphPages) {
    emit({ phase: "graph", label: "没有可抽取的知识来源，跳过图谱构建", done: 0, total: 0 });
  } else if (!configured) {
    graph.skippedReason = "未配置模型，跳过图谱构建";
    warnings.push("未配置模型，知识图谱未构建。");
    emit({ phase: "graph", label: "未配置模型，跳过图谱构建", done: 0, total: graphPages });
  } else {
    emit({ phase: "graph", label: "正在构建知识图谱", done: 0, total: graphPages });
    let offset = 0;
    for (let guard = 0; guard < 1000; guard += 1) {
      const batch = await extractGraphBatch(kbId, offset, 4);
      if (!batch.configured) {
        graph.skippedReason = "未配置模型，跳过图谱构建";
        break;
      }
      graph.errors += batch.errors.length;
      for (const item of batch.errors) {
        if (graph.errorSamples.length < 3) graph.errorSamples.push(item);
      }
      emit({ phase: "graph", label: "正在构建知识图谱", done: batch.done, total: batch.total });
      if (batch.finished || batch.done <= offset) break;
      offset = batch.done;
    }
    const finalGraph = knowledgeGraphStats(kbId);
    graph.pages = finalGraph.totalPages;
    graph.nodes = finalGraph.nodes;
    graph.edges = finalGraph.edges;
    if (graph.errors) {
      warnings.push(
        `${graph.errors} 个页面图谱抽取失败，可在详情页重新构建${graph.errorSamples[0] ? `（${graph.errorSamples[0].error}）` : ""}。`,
      );
    }
  }

  emit({ phase: "done", label: "知识库初始化完成" });
  return {
    via,
    scaffold,
    skeleton: { created: skeleton.created.length, errors: skeleton.errors.length },
    wiki: {
      configured: wiki.configured,
      scanned: wiki.scanned,
      groups: wiki.groups,
      pages: wiki.pages.length,
      images: wiki.images,
      skipped: wiki.skipped.length,
      errors: wiki.errors.length,
      errorSamples: wiki.errors.slice(0, 3),
    },
    sync,
    contentPages,
    captions,
    graph,
    warnings,
  };
}
