"use server";

import { revalidatePath } from "next/cache";
import { saveKbLexiconEntry, type KbLexiconEntry } from "@/lib/kb/lexicon";
import { all } from "@/lib/db";
import { isAbsolute, resolve } from "node:path";
import {
  addActivity,
  allKnowledgeOptions,
  getKnowledgeBase,
  listAllWikiPagesForKb,
  listKnowledgeBasePaths,
  listWikiImagesAllForKb,
  listWikiImagesForKb,
  renameKnowledgeBase,
  setKnowledgeBaseGlobal,
  setProjectKnowledgeBases,
  type KnowledgeOption,
} from "@/lib/queries";
import type { WikiImageListItem } from "@/lib/types";
import { deleteKnowledgeBaseData } from "@/lib/knowledge";
import { removeStoreDir } from "@/lib/kb-store";
import { pickFolderNative } from "@/lib/knowledge-folder";
import {
  createKnowledgeBaseFromFolder,
  planPickedFolder,
  type CreateKnowledgeBaseFromFolderResult,
  type PickedFolderInfo,
} from "@/lib/kb-create";
import {
  KB_CHAT_SUGGESTIONS_DEFAULT,
  KB_CHAT_SUGGESTIONS_KEY,
  KB_OVERVIEW_DESC_DEFAULT,
  KB_OVERVIEW_DESC_KEY,
  getKbChatSuggestions,
  getKbOverviewDesc,
  setSetting,
} from "@/lib/queries";
import { graphViewData, knowledgeGraphStats, type GraphStats, type GraphViewData } from "@/lib/knowledge-graph";
import {
  extractGraphBatch,
  getGraphBuildStatus,
  type GraphBatchResult,
  type GraphBuildStatus,
} from "@/lib/knowledge-graph-extract";
import {
  captionImagesBatch,
  getCaptionBuildStatus,
  type CaptionBuildStatus,
  type ImageCaptionBatchResult,
} from "@/lib/knowledge-image-caption";
import { imageCaptionStats, type ImageStats } from "@/lib/knowledge-images";
import { syncKnowledgeBaseFromPath, type WikiSyncResult } from "@/lib/knowledge-sync";
import {
  getWikiPageDetail,
  type WikiPageDetail as WikiPageDetailRecord,
} from "@/lib/knowledge-wiki";

/** 全量知识库选项，供项目管理页「关联知识库」选择。 */
export async function fetchKnowledgeOptionsAction(): Promise<KnowledgeOption[]> {
  return allKnowledgeOptions();
}

/** 设置项目关联的知识库（勾选关联 / 取消关联）。 */
export async function setProjectKnowledgeBasesAction(projectId: string, kbIds: string[]) {
  setProjectKnowledgeBases(projectId, kbIds);
  revalidatePath("/projects");
  revalidatePath("/knowledge-base");
}

/** 切换单个知识库生效范围：项目模式绑定 projectId，全局模式传 null。 */
export async function setKnowledgeBaseGlobalAction(kbId: string, isGlobal: boolean) {
  setKnowledgeBaseGlobal(kbId, isGlobal);
  revalidatePath("/projects");
  revalidatePath("/knowledge-base");
  revalidatePath(`/knowledge-base/${kbId}`);
}

export async function getKnowledgeBaseAction(id: string) {
  return getKnowledgeBase(id);
}

export type { CreateKnowledgeBaseFromFolderResult, PickedFolderInfo };

/**
 * 吊起原生文件夹选择器（Finder，可新建文件夹），并给出「复制入库」计划：
 * 已建过知识库的来源目录返回现有知识库供本次会话引用；新目录返回目标存储位置与复制规模，
 * 交由前端弹窗确认。此函数不产生任何写操作。
 */
export async function pickKnowledgeBaseFolderAction(): Promise<PickedFolderInfo> {
  return planPickedFolder(await pickFolderNative());
}

/**
 * 确认后创建知识库（Server Action 入口，兼容旧调用）：
 * 复制 → 建记录 → 初始化编排（规则索引 / 拆分同步 / 图片描述 / 图谱）。
 * 需要进度反馈时使用 /api/kb-create SSE 路由。
 */
export async function createKnowledgeBaseFromFolderAction(
  pathInput: string,
): Promise<CreateKnowledgeBaseFromFolderResult> {
  const created = await createKnowledgeBaseFromFolder(pathInput);
  revalidatePath("/knowledge-base");
  revalidatePath(`/knowledge-base/${created.id}`);
  return created;
}

/** 重命名知识库（侧边栏右键菜单）。 */
export async function renameKnowledgeBaseAction(id: string, name: string): Promise<void> {
  renameKnowledgeBase(id, name);
  revalidatePath("/knowledge-base");
  revalidatePath(`/knowledge-base/${id}`);
}

/**
 * 移除知识库及其派生数据（侧边栏右键菜单）。
 * 项目存储区（data/wiki）内的本地副本一并删除；外部源目录不受影响（removeStoreDir 只处理存储区内路径）。
 * 返回 storageRemoved 供前端提示是否同时删除了文件。
 */
export async function deleteKnowledgeBaseAction(id: string): Promise<{ storageRemoved: boolean }> {
  const kb = getKnowledgeBase(id);
  if (!kb) throw new Error("知识库不存在");
  const storedPath = (kb.path ?? "").trim();
  deleteKnowledgeBaseData(id);

  // adopt 模式下多个知识库可能绑定同一目录：仍有引用时保留，避免误删共享副本。
  const stillReferenced = storedPath
    ? listKnowledgeBasePaths().some((item) => (item.path ?? "").trim() === storedPath)
    : false;
  const storageRemoved =
    storedPath && !stillReferenced
      ? removeStoreDir(isAbsolute(storedPath) ? storedPath : resolve(process.cwd(), storedPath))
      : false;

  addActivity(kb.project_id, "移除知识库", `移除知识库「${kb.name}」${storageRemoved ? "及其本地副本" : ""}`);
  revalidatePath("/knowledge-base");
  revalidatePath(`/knowledge-base/${id}`);
  return { storageRemoved };
}

/** 知识库详情页 / 图片面板：图片列表。 */
export async function fetchWikiImagesAction(kbId: string, page = 1, pageSize = 12) {
  return listWikiImagesForKb(kbId, page, pageSize);
}

/** 全量图片（按页面目录树分组管理用）。 */
export async function fetchWikiImagesAllAction(kbId: string): Promise<WikiImageListItem[]> {
  return listWikiImagesAllForKb(kbId);
}

/** Wiki 工作台页面树（全量轻量行，不含正文）。 */
export async function fetchWikiPagesAllAction(kbId: string) {
  return listAllWikiPagesForKb(kbId);
}

/** Wiki 页面详情（当前版本 + 出入链标题）。 */
export async function fetchWikiPageDetailAction(kbId: string, slug: string): Promise<WikiPageDetailRecord | undefined> {
  return getWikiPageDetail(kbId, slug);
}

/** 同步本地 wiki 目录：扫描知识库绑定目录下的文档，解析并按文件幂等导入。force=true 时强制重解析。 */
export async function syncKnowledgeBaseFromPathAction(kbId: string, force = false): Promise<WikiSyncResult> {
  const result = await syncKnowledgeBaseFromPath(kbId, { force });
  revalidatePath("/knowledge-base");
  return result;
}

/** 知识图谱统计：节点/边/已抽取页面数，供抽屉展示。 */
export async function getKnowledgeGraphStatsAction(kbId: string): Promise<GraphStats> {
  return knowledgeGraphStats(kbId);
}

/** 知识图谱子图：供抽屉里的图谱视图使用（Obsidian 风格交互，上限放宽以展示更大规模） */
export async function getKnowledgeGraphDataAction(kbId: string): Promise<GraphViewData> {
  return graphViewData(kbId, 150, 400);
}

/** 分批抽取知识图谱；前端循环调用直到 finished。全部完成后用缓存重建节点/边。 */
export async function extractKnowledgeGraphBatchAction(
  kbId: string,
  offset: number,
  limit = 4,
): Promise<GraphBatchResult> {
  // 后台自动构建进行中时拒绝手动批次，避免同一来源并发重复调用模型。
  if (getGraphBuildStatus(kbId).running) {
    return {
      configured: true,
      total: 0,
      done: 0,
      processed: 0,
      skipped: 0,
      errors: [{ page: "", error: "后台自动构建进行中，请稍候再试" }],
      finished: false,
      nodes: 0,
      edges: 0,
    };
  }
  const result = await extractGraphBatch(kbId, offset, limit);
  if (result.finished) revalidatePath("/knowledge-base");
  return result;
}

/** 后台自动构建状态（目录同步触发的首次构建 / 新增来源更新），供图谱面板轮询。 */
export async function graphBuildStatusAction(kbId: string): Promise<GraphBuildStatus> {
  return getGraphBuildStatus(kbId);
}

/** 一次性构建完整知识图谱（内部循环抽取直到 finished），供同步后自动调用。 */
export async function buildKnowledgeGraphAction(
  kbId: string,
): Promise<{ nodes: number; edges: number; configured: boolean }> {
  let offset = 0;
  let nodes = 0;
  let edges = 0;
  let configured = true;
  for (let guard = 0; guard < 500; guard++) {
    const result = await extractGraphBatch(kbId, offset, 4);
    if (!result.configured) {
      configured = false;
      break;
    }
    if (result.finished) {
      nodes = result.nodes;
      edges = result.edges;
      break;
    }
    if (result.done <= offset) break;
    offset = result.done;
  }
  if (nodes || edges) revalidatePath("/knowledge-base");
  return { nodes, edges, configured };
}

/** 图片描述统计：总图片数 / 已生成描述数。 */
export async function getImageCaptionStatsAction(kbId: string): Promise<ImageStats> {
  return imageCaptionStats(kbId);
}

/** 分批生成图片描述；前端循环调用直到 finished。 */
export async function captionImagesBatchAction(kbId: string, offset: number, limit = 3): Promise<ImageCaptionBatchResult> {
  // 后台自动描述进行中时拒绝手动批次，避免同一图片并发重复调用模型。
  if (getCaptionBuildStatus(kbId).running) {
    return {
      configured: true,
      total: 0,
      done: 0,
      processed: 0,
      skipped: 0,
      fallback: 0,
      errors: [{ url: "", error: "后台自动描述进行中，请稍候再试" }],
      finished: false,
    };
  }
  const result = await captionImagesBatch(kbId, offset, limit);
  if (result.finished) revalidatePath("/knowledge-base");
  return result;
}

/** 后台自动描述状态（目录同步触发的图片描述生成），供图片面板轮询。 */
export async function captionBuildStatusAction(kbId: string): Promise<CaptionBuildStatus> {
  return getCaptionBuildStatus(kbId);
}

// ---------- 界面文案设置 ----------

export async function fetchKbOverviewDescAction(): Promise<string> {
  return getKbOverviewDesc();
}

/** 保存知识库概览的默认描述文案；保存后刷新知识库页面（详情页为动态渲染，下次进入即生效）。 */
export async function saveKbOverviewDescAction(text: string): Promise<string> {
  const value = text.trim().slice(0, 500);
  setSetting(KB_OVERVIEW_DESC_KEY, value);
  revalidatePath("/knowledge-base");
  return value || KB_OVERVIEW_DESC_DEFAULT;
}

export async function fetchKbSuggestionsAction(): Promise<string[]> {
  return getKbChatSuggestions();
}

/** 保存对话预置提示词：每行一条（去空行、最多 10 条）；全部清空时恢复默认。 */
export async function saveKbSuggestionsAction(text: string): Promise<string[]> {
  const list = text.split("\n").map((line) => line.trim()).filter(Boolean).slice(0, 10);
  setSetting(KB_CHAT_SUGGESTIONS_KEY, list.join("\n"));
  revalidatePath("/knowledge-base");
  return list.length ? list : KB_CHAT_SUGGESTIONS_DEFAULT;
}

/** 图谱实体别名导入同义词表：按关系数取高价值实体（默认前 40 个），别名与主词一致的跳过。 */
export async function importGraphAliasesAction(
  kbId: string,
  minDegree = 2,
  cap = 40,
): Promise<{ imported: number; skipped: number }> {
  const rows = all<{ name: string; aliases_json: string | null }>(
    `SELECT n.name, n.aliases_json,
            (SELECT COUNT(*) FROM kg_edges e
             WHERE e.kb_id = n.kb_id AND (e.from_id = n.id OR e.to_id = n.id)) AS deg
     FROM kg_nodes n
     WHERE n.kb_id = ? AND n.aliases_json IS NOT NULL AND n.aliases_json != '[]'
     ORDER BY deg DESC, name ASC
     LIMIT ?`,
    [kbId, cap],
  );
  let imported = 0;
  let skipped = 0;
  for (const row of rows) {
    let aliases: string[] = [];
    try {
      const parsed = JSON.parse(row.aliases_json ?? "[]") as unknown;
      if (Array.isArray(parsed)) aliases = parsed.filter((a): a is string => typeof a === "string" && Boolean(a.trim()));
    } catch {
      aliases = [];
    }
    const cleaned = aliases.filter((a) => a.trim() && a.trim() !== row.name);
    if (!cleaned.length) {
      skipped += 1;
      continue;
    }
    saveKbLexiconEntry(kbId, row.name, cleaned);
    imported += 1;
  }
  revalidatePath("/knowledge-base");
  return { imported, skipped };
}
