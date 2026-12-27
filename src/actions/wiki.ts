"use server";

import { revalidatePath } from "next/cache";
import { createHash } from "node:crypto";
import { mkdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { removeChunksBySource } from "@/lib/knowledge";
import { rebuildKnowledgeGraph } from "@/lib/knowledge-graph";
import { captionChunkRef, deleteWikiImage, listImages, upsertWikiImage } from "@/lib/knowledge-images";
import {
  buildFrontmatter,
  deleteWikiPageRecord,
  getWikiPage,
  nextWikiPagePath,
  normalizeWikiPath,
} from "@/lib/knowledge-wiki";
import { resolveWikiDirForWrite, syncKnowledgeBaseFromPath } from "@/lib/knowledge-sync";
import {
  deleteKbLexiconEntry,
  importKbLexiconText,
  listKbLexicon,
  saveKbLexiconEntry,
  type KbLexiconEntry,
  type KbLexiconImportResult,
} from "@/lib/kb/lexicon";
import { getKnowledgeBase } from "@/lib/queries";
import { ensureUploadsDir, uploadUrl } from "@/lib/uploads";

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"]);
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;

function refresh(kbId: string) {
  revalidatePath("/knowledge-base");
  revalidatePath(`/knowledge-base/${kbId}`);
}

function projectIdOf(kbId: string): string | null {
  return getKnowledgeBase(kbId)?.project_id ?? null;
}

function imageTypeError(file: File): string | null {
  if (file.size > MAX_IMAGE_BYTES) return "图片不能超过 6MB";
  const dot = file.name.lastIndexOf(".");
  const ext = dot >= 0 ? file.name.slice(dot).toLowerCase() : "";
  if (!IMAGE_EXT.has(ext)) return "仅支持 png / jpg / webp / gif / bmp 图片";
  return null;
}

function exists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

/** 页面文件的 vault 目录；知识库必须为本地 wiki 且有可用目录。 */
function vaultDirOf(kbId: string): string {
  const kb = getKnowledgeBase(kbId);
  if (!kb) throw new Error("知识库不存在");
  if (kb.category !== "local-wiki") throw new Error("仅「本地 wiki」知识库支持文件化页面");
  const dir = resolveWikiDirForWrite(kb.path || kb.name);
  if (!dir) throw new Error(`无法解析知识库目录「${kb.path ?? ""}」`);
  return dir;
}

/** 组装 Obsidian 文件内容：frontmatter + 正文。 */
function pageMarkdown(fields: {
  title: string;
  content: string;
  tags?: string[];
  aliases?: string[];
  summary?: string;
}): string {
  return `${buildFrontmatter({
    title: fields.title,
    tags: fields.tags,
    aliases: fields.aliases,
    summary: fields.summary,
  })}\n\n${fields.content ?? ""}`;
}

// ---------- 页面维护（文件化：写入 vault 目录后重新同步入库） ----------

export interface WikiPageInput {
  title: string;
  content: string;
  folderPath?: string;
  summary?: string;
  aliases?: string[];
  tags?: string[];
  /** 完全 Markdown 模式：原样写入 vault 的全文（含 frontmatter），提供时忽略其余字段 */
  raw?: string;
}

export interface WikiPageWriteResult {
  path: string;
  slug: string;
}

/** 新建 wiki 页面：写入 vault 目录文件（frontmatter + 正文）并重新同步入库。 */
export async function createWikiPageAction(kbId: string, input: WikiPageInput): Promise<WikiPageWriteResult> {
  if (!input.title?.trim()) throw new Error("页面标题不能为空");
  const dir = vaultDirOf(kbId);
  const folder = normalizeWikiPath(input.folderPath ?? "");
  const path = nextWikiPagePath(kbId, folder, input.title.trim());
  const target = join(dir, ...path.split("/"));
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, input.raw?.trim() ? input.raw : pageMarkdown({
    title: input.title.trim(),
    content: input.content ?? "",
    tags: input.tags,
    aliases: input.aliases,
    summary: input.summary,
  }), "utf8");
  await syncKnowledgeBaseFromPath(kbId);
  refresh(kbId);
  return { path, slug: getWikiPage(kbId, path)?.slug ?? "" };
}

/** 编辑 wiki 页面：重写 vault 文件并重新同步（历史版本由同步的版本快照保留）。 */
export async function updateWikiPageAction(kbId: string, path: string, input: WikiPageInput): Promise<WikiPageWriteResult> {
  if (!input.title?.trim()) throw new Error("页面标题不能为空");
  const page = getWikiPage(kbId, path);
  if (!page || page.deleted_at) throw new Error("页面不存在或已删除");
  const dir = vaultDirOf(kbId);
  const target = join(dir, ...path.split("/"));
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, input.raw?.trim() ? input.raw : pageMarkdown({
    title: input.title.trim(),
    content: input.content ?? "",
    tags: input.tags,
    aliases: input.aliases,
    summary: input.summary,
  }), "utf8");
  await syncKnowledgeBaseFromPath(kbId);
  refresh(kbId);
  return { path, slug: getWikiPage(kbId, path)?.slug ?? "" };
}

/** 删除页面：删除 vault 文件 + 软删除记录 + 清理分块/图片描述/链接/图谱。 */
export async function deleteWikiPageAction(kbId: string, path: string): Promise<void> {
  const page = getWikiPage(kbId, path);
  if (!page || page.deleted_at) return;
  const dir = vaultDirOf(kbId);
  const target = join(dir, ...path.split("/"));
  if (exists(target)) {
    try {
      unlinkSync(target);
    } catch (err) {
      console.warn("[wiki] 删除 vault 文件失败:", (err as Error).message);
    }
  }
  removeChunksBySource(kbId, page.path);
  for (const image of listImages(kbId)) {
    if (image.source_ref !== page.path) continue;
    removeChunksBySource(kbId, captionChunkRef(image.source_ref, image.url));
    deleteWikiImage(kbId, image.url);
  }
  deleteWikiPageRecord(kbId, page.path);
  try {
    rebuildKnowledgeGraph(kbId);
  } catch {
    /* 图谱重建失败不影响页面删除 */
  }
  refresh(kbId);
}

/** 新建文件夹：在知识库 vault 目录下创建目录（Obsidian 语义：空文件夹只落盘，放入页面后出现在目录树）。 */
export async function createWikiFolderAction(kbId: string, folderPath: string): Promise<string> {
  const name = normalizeWikiPath(folderPath);
  if (!name) throw new Error("文件夹名称不能为空");
  const dir = vaultDirOf(kbId);
  const target = join(dir, ...name.split("/"));
  mkdirSync(target, { recursive: true });
  refresh(kbId);
  return name;
}

/** 编辑器上传图片：落盘 uploads/kb/<kbId>/ 并登记 wiki_images，返回可插入的 URL。 */
export async function uploadWikiImageAction(kbId: string, formData: FormData): Promise<{ url: string; name: string }> {
  const file = formData.get("file");
  if (!(file instanceof File)) throw new Error("未收到图片文件");
  const typeError = imageTypeError(file);
  if (typeError) throw new Error(typeError);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 24);
  const ext = file.name.slice(file.name.lastIndexOf(".")).toLowerCase();
  const fileName = `${hash}${ext}`;
  const dir = ensureUploadsDir("kb", kbId);
  const target = join(dir, fileName);
  if (!exists(target)) writeFileSync(target, bytes);
  const url = uploadUrl("kb", kbId, fileName);
  upsertWikiImage({
    kbId,
    projectId: projectIdOf(kbId),
    sourceRef: "manual",
    url,
    originalSrc: file.name,
    alt: file.name,
  });
  return { url, name: file.name };
}

// ---------- 同义词表（借鉴 Knowly 全局词表）：主词 + 别名同义组，问答检索查询侧扩展 ----------

export async function listKbLexiconAction(kbId: string): Promise<KbLexiconEntry[]> {
  return listKbLexicon(kbId);
}

export async function saveKbLexiconAction(kbId: string, term: string, aliases: string[]): Promise<KbLexiconEntry> {
  const entry = saveKbLexiconEntry(kbId, term, aliases);
  refresh(kbId);
  return entry;
}

export async function deleteKbLexiconAction(kbId: string, id: string): Promise<void> {
  deleteKbLexiconEntry(kbId, id);
  refresh(kbId);
}

export async function importKbLexiconAction(kbId: string, text: string): Promise<KbLexiconImportResult> {
  const result = importKbLexiconText(kbId, text);
  refresh(kbId);
  return result;
}
