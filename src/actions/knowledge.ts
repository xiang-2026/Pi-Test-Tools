"use server";

import { revalidatePath } from "next/cache";
import { statSync } from "node:fs";
import { basename } from "node:path";
import {
  addActivity,
  allKnowledgeOptions,
  createKnowledgeBase,
  getKnowledgeBase,
  listAllWikiPagesForKb,
  listKnowledgeBasePaths,
  listWikiImagesAllForKb,
  listWikiImagesForKb,
  renameKnowledgeBase,
  setProjectKnowledgeBases,
  type KnowledgeOption,
} from "@/lib/queries";
import type { WikiImageListItem } from "@/lib/types";
import { deleteKnowledgeBaseData } from "@/lib/knowledge";
import { ensureKbCarrierFile, pickFolderNative } from "@/lib/knowledge-folder";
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

export async function getKnowledgeBaseAction(id: string) {
  return getKnowledgeBase(id);
}

export interface CreateKnowledgeBaseFromFolderResult {
  id: string;
  name: string;
  path: string;
  /** 本次创建的载体文件（已存在或目录非空时为 null）。 */
  createdFile: string | null;
}

/**
 * 选择结果：
 * - existing：路径已绑定知识库，本次会话直接引用，不新建；
 * - new：新路径，弹窗确认后作为空知识库初始化。
 */
export type PickedFolderInfo =
  | { kind: "existing"; id: string; path: string; name: string }
  | { kind: "new"; path: string; name: string };

/** 校验新路径是否可作为空知识库初始化（存在、非重名、未被占用），返回知识库名称。 */
function validateNewFolderPath(path: string): string {
  try {
    if (!statSync(path).isDirectory()) throw new Error("所选路径不是文件夹");
  } catch (err) {
    throw new Error(`所选路径不可用：${(err as Error).message}`);
  }
  const name = basename(path).slice(0, 60) || "新建知识库";
  if (allKnowledgeOptions().some((kb) => kb.name === name)) {
    throw new Error(`知识库「${name}」已存在，请换一个文件夹`);
  }
  const duplicated = listKnowledgeBasePaths().find(
    (kb) => (kb.path ?? "").replace(/\\/g, "/").replace(/\/+$/, "") === path,
  );
  if (duplicated) throw new Error(`该目录已被知识库「${duplicated.name}」使用`);
  return name;
}

/**
 * 吊起原生文件夹选择器（Finder，可新建文件夹）：
 * 已绑定的路径返回现有知识库供本次会话引用；新路径校验后返回信息，交由前端弹窗确认。
 */
export async function pickKnowledgeBaseFolderAction(): Promise<PickedFolderInfo> {
  const path = (await pickFolderNative()).replace(/\/+$/, "");
  const existing = listKnowledgeBasePaths().find(
    (kb) => (kb.path ?? "").replace(/\\/g, "/").replace(/\/+$/, "") === path,
  );
  if (existing) {
    return { kind: "existing", id: existing.id, path, name: existing.name };
  }
  return { kind: "new", path, name: validateNewFolderPath(path) };
}

/**
 * 确认后创建空知识库：在所选目录内确保载体文件存在后创建本地 wiki 知识库并同步；
 * 同步失败回滚知识库记录。
 */
export async function createKnowledgeBaseFromFolderAction(pathInput: string): Promise<CreateKnowledgeBaseFromFolderResult> {
  const path = pathInput.trim().replace(/\/+$/, "");
  const name = validateNewFolderPath(path);
  const createdFile = ensureKbCarrierFile(path, name);
  const kbId = createKnowledgeBase({
    project_id: null,
    name,
    description: `本地 wiki，目录：${path}`,
    category: "local-wiki",
    path,
  });
  try {
    await syncKnowledgeBaseFromPath(kbId);
  } catch (err) {
    deleteKnowledgeBaseData(kbId);
    throw err;
  }
  revalidatePath("/knowledge-base");
  revalidatePath(`/knowledge-base/${kbId}`);
  return { id: kbId, name, path, createdFile };
}

/** 重命名知识库（侧边栏右键菜单）。 */
export async function renameKnowledgeBaseAction(id: string, name: string): Promise<void> {
  renameKnowledgeBase(id, name);
  revalidatePath("/knowledge-base");
  revalidatePath(`/knowledge-base/${id}`);
}

/** 移除知识库及其派生数据（侧边栏右键菜单）；绑定目录与上传副本保留。 */
export async function deleteKnowledgeBaseAction(id: string): Promise<void> {
  const kb = getKnowledgeBase(id);
  if (!kb) throw new Error("知识库不存在");
  deleteKnowledgeBaseData(id);
  addActivity(kb.project_id, "移除知识库", `移除知识库「${kb.name}」`);
  revalidatePath("/knowledge-base");
  revalidatePath(`/knowledge-base/${id}`);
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
