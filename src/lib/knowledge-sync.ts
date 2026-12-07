// 本地 wiki 目录同步（对齐 WeKnora 存储模型）：
// - 文档解析为 Markdown 后，完整正文写入 wiki_pages（content/summary/slug/source_refs/chunk_refs）；
// - 检索分块仍然写入 knowledge_chunks，chunk_refs 记录页面引用的分块 ID；
// - 图片复制到 data/uploads/kb/<kbId>/，Markdown 引用重写为 /api/files URL；
// - 页面链接（out_links/in_links）与 wiki_links 索引在同步结束后统一重建；
// - 增量：文件内容哈希未变化则跳过；文件删除后软删除页面并清理分块。
// 绑定目录的解析顺序见 wikiDirCandidates：绝对路径原样使用，项目内相对路径（data/wiki/<名>）优先，
// 历史遗留的「仅有目录名」路径再回退到 KB_LOCAL_ROOT。

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { all, get, run } from "./db";
import { addChunk, removeChunksBySource, splitMarkdownSections } from "./knowledge";
import { rebuildKnowledgeGraph } from "./knowledge-graph";
import { scheduleAutoGraphBuild, type GraphAutoBuildReason } from "./knowledge-graph-extract";
import { captionChunkRef, deleteWikiImage, listImageUrls, upsertWikiImage } from "./knowledge-images";
import { scheduleAutoCaption } from "./knowledge-image-caption";
import {
  aliasesFromMarkdown,
  deleteWikiSource,
  ensureWikiBackfill,
  extractImageRefs,
  getWikiPage,
  isExternalTarget,
  listWikiPages,
  normalizeWikiPath,
  pageName,
  parseFrontmatter,
  rebuildWikiPageLinks,
  saveWikiPage,
  stripFrontmatter,
  summarizeWikiContent,
  tagsFromMarkdown,
  titleFromMarkdown,
} from "./knowledge-wiki";
import { parseDocument } from "./parse";
import { UPLOAD_ACCEPT, UPLOAD_MAX_BYTES } from "./parse/scopes";
import { ensureUploadsDir, uploadUrl } from "./uploads";

const DEFAULT_LOCAL_ROOT = "./data/wiki";
const MAX_DEPTH = 4;
/** 单次同步最多扫描的文件数（与 KB_STORE_MAX_FILES 不同：这里限制的是索引量）。 */
export const SYNC_MAX_FILES = 200;

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tif", ".tiff"]);
const ALL_EXT = new Set(
  UPLOAD_ACCEPT.split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
);
const DOC_EXT = new Set([...ALL_EXT].filter((ext) => !IMAGE_EXT.has(ext)));

// 知识库元文件，与 kb/vault.ts 的 KB_META_FILES 保持一致（反向导入会形成循环依赖，故本地声明）。
// 这类文件是库约定文件（智能体规则/索引），标题固定用文件名，不取正文 H1——其 H1 是「库名 · 用途」的说明性标题。
const META_FILE_NAMES = new Set(["CLAUDE.md", "AGENTS.md", "README.md"]);

export interface WikiSyncResult {
  dir: string;
  /** 已导入的文档（含独立图片），附分块数。 */
  files: Array<{ file: string; chunks: number }>;
  /** 导入的 wiki 页面数。 */
  pages: number;
  /** 关联/导入的图片数。 */
  images: number;
  /** 解析出的页面内部链接数。 */
  links: number;
  skipped: string[];
  errors: Array<{ file: string; error: string }>;
  totalChunks: number;
  /** 本次同步是否异步触发了图谱自动构建（首次构建 / 新增来源更新）。 */
  graphAutoBuild?: { started: boolean; reason: GraphAutoBuildReason | null; skipped: string | null };
  /** 同步触发的图片自动描述结果（started=false 且 skipped=null 表示无需生成）。 */
  imageAutoCaption?: { started: boolean; skipped: string | null };
}

interface ImageMeta {
  url: string;
  alt?: string;
  source?: string;
}

/**
 * 知识库绑定目录的候选绝对路径：
 * - 绝对路径（历史数据 / 直接绑定外部目录）原样使用；
 * - 项目内相对路径（`data/wiki/<目录名>`，新建成知识库的标准形态）先按项目根解析；
 * - 兼容历史的「仅有目录名」相对路径：再回退到 KB_LOCAL_ROOT（默认 ./data/wiki）。
 */
export function wikiDirCandidates(path: string): string[] {
  const p = path.trim().replace(/[\\/]+$/, "");
  if (!p) return [];
  if (isAbsolute(p)) return [p];
  const root = process.env.KB_LOCAL_ROOT?.trim() || DEFAULT_LOCAL_ROOT;
  const fromProject = resolve(process.cwd(), p);
  const fromLegacyRoot = resolve(process.cwd(), root, p);
  if (fromProject === fromLegacyRoot) return [fromProject];
  // 带目录层级（data/wiki/xxx）= 项目内存储区路径，按项目根解析；裸目录名 = 历史形态，仍按 KB_LOCAL_ROOT 解析，
  // 避免 resolveWikiDirForWrite 把历史知识库的目录建到项目根下。
  return p.includes("/") ? [fromProject, fromLegacyRoot] : [fromLegacyRoot, fromProject];
}

/** 解析知识库绑定的目录：绝对路径直接使用；相对名称依次尝试 KB_LOCAL_ROOT 与当前工作目录。 */
export function resolveWikiDir(path: string): string | null {
  for (const c of wikiDirCandidates(path)) {
    try {
      if (existsSync(c) && statSync(c).isDirectory()) return c;
    } catch {
      /* 无权限等情况视为不存在 */
    }
  }
  return null;
}

/** 解析绑定目录并在不存在时创建（LLM 转换/页面写入需要 vault 目录始终存在）。 */
export function resolveWikiDirForWrite(path: string): string | null {
  for (const c of wikiDirCandidates(path)) {
    try {
      mkdirSync(c, { recursive: true });
      return c;
    } catch {
      /* 尝试下一个候选 */
    }
  }
  return null;
}

// 知识库根目录的 AGENTS.md 与 Raw/ 只供 Agent 读取，不作为 Wiki 页面同步；
// CLAUDE.md / README.md 作为规则与索引也同时展示在目录树中。
const VAULT_META_FILES = new Set(["AGENTS.md"]);
const VAULT_RAW_DIR = "Raw";

function walk(root: string, dir: string, depth: number, out: string[]): void {
  if (depth > MAX_DEPTH || out.length >= SYNC_MAX_FILES) return;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries.sort()) {
    const full = join(dir, name);
    if (dir === root) {
      if (VAULT_META_FILES.has(name)) continue;
      if (name === VAULT_RAW_DIR) continue;
    }
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      // 隐藏目录（.obsidian / .git 等）与 node_modules 是工具配置，不是知识内容，任何层级都不导入
      if (name.startsWith(".") || name === "node_modules") continue;
      walk(root, full, depth + 1, out);
    } else if (st.isFile()) {
      const ext = extname(name).toLowerCase();
      if (DOC_EXT.has(ext) || IMAGE_EXT.has(ext)) out.push(full);
    }
    if (out.length >= SYNC_MAX_FILES) return;
  }
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function fileRel(dir: string, file: string): string {
  return normalizeWikiPath(relative(dir, file));
}

/** 把 Markdown 里的本地图片复制到 uploads 并重写为 /api/files URL；外部/已托管图片保留原地址。 */
function rewriteImages(
  markdown: string,
  pageRel: string,
  root: string,
  kbId: string,
  referenced: Set<string>,
): { markdown: string; images: ImageMeta[] } {
  let result = markdown;
  const images: ImageMeta[] = [];
  const seen = new Set<string>();
  for (const ref of extractImageRefs(markdown)) {
    const alt = ref.alt.trim() || pageName(ref.src) || "图片";
    let url: string | undefined;
    let source: string | undefined;

    if (ref.src.startsWith("/api/files/")) {
      url = ref.src;
      source = ref.src;
    } else if (isExternalTarget(ref.src)) {
      url = ref.src;
      source = ref.src;
    } else if (ref.src.startsWith("data:")) {
      continue;
    } else {
      const local = resolveLocalImage(root, pageRel, ref.src);
      if (local) {
        try {
          const copied = copyImageToUploads(local, kbId);
          url = copied;
          source = ref.src;
          referenced.add(local);
        } catch (err) {
          console.warn(`[knowledge-sync] 图片复制失败 ${ref.src}:`, (err as Error).message);
        }
      }
    }

    if (!url) continue;
    result = result.split(ref.raw).join(`![${alt}](${url})`);
    if (!seen.has(url)) {
      seen.add(url);
      images.push({ url, alt, source });
    }
  }
  return { markdown: result, images };
}

function resolveLocalImage(root: string, pageRel: string, src: string): string | null {
  if (!src || src.startsWith("data:") || src.startsWith("/api/files/") || isExternalTarget(src)) return null;
  let raw = src.split(/[?#]/)[0].trim();
  try {
    raw = decodeURIComponent(raw);
  } catch {
    /* 保留原值 */
  }
  if (!raw) return null;
  const target = raw.startsWith("/")
    ? resolve(root, raw.replace(/^\/+/, ""))
    : resolve(root, dirname(pageRel), raw);
  const rel = relative(root, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  try {
    if (existsSync(target) && statSync(target).isFile()) return target;
  } catch {
    /* 无权限等视为不存在 */
  }
  return null;
}

function copyImageToUploads(file: string, kbId: string): string {
  const bytes = readFileSync(file);
  const hash = sha256(bytes).slice(0, 24);
  const ext = extname(file).toLowerCase() || ".bin";
  const fileName = `${hash}${ext}`;
  const dir = ensureUploadsDir("kb", kbId);
  const target = join(dir, fileName);
  if (!existsSync(target)) writeFileSync(target, bytes);
  return uploadUrl("kb", kbId, fileName);
}

/** 同步互斥：同一知识库不允许并发同步（手动同步 + 对话归档/提案落盘的后台同步可能同时触发），
 * 交错执行会让 removeChunksBySource→addChunk 序列产生重复分块/丢页面（与图谱构建的 runningBuilds 同款防重入）。 */
const syncingKbs = new Set<string>();

/** 同步本地 wiki 知识库：扫描绑定目录，按 WeKnora 页面模型写入文档、图片与页面链接。 */
export async function syncKnowledgeBaseFromPath(
  kbId: string,
  options: { force?: boolean; skipAutoHooks?: boolean } = {},
): Promise<WikiSyncResult> {
  if (syncingKbs.has(kbId)) throw new Error("该知识库正在同步中，请稍候再试");
  syncingKbs.add(kbId);
  try {
    return await doSyncKnowledgeBase(kbId, options);
  } finally {
    syncingKbs.delete(kbId);
  }
}

async function doSyncKnowledgeBase(
  kbId: string,
  options: { force?: boolean; skipAutoHooks?: boolean },
): Promise<WikiSyncResult> {
  const kb = get<{ id: string; name: string; path: string | null; category: string | null; project_id: string | null }>(
    `SELECT id, name, path, category, project_id FROM knowledge_bases WHERE id = ?`,
    [kbId],
  );
  if (!kb) throw new Error("知识库不存在");
  if (kb.category !== "local-wiki") throw new Error("仅「本地 wiki」类型支持目录同步");
  const dir = resolveWikiDir(kb.path ?? "");
  if (!dir) {
    throw new Error(
      `未找到知识库目录「${kb.path ?? ""}」。新建知识库会把所选目录复制到项目的知识库存储区（默认 data/wiki），` +
        `若目录被手动删除，请重新创建知识库或恢复该目录后重试。`,
    );
  }

  const files: string[] = [];
  walk(dir, dir, 0, files);
  const docs = files.filter((file) => DOC_EXT.has(extname(file).toLowerCase()));
  const imageFiles = files.filter((file) => IMAGE_EXT.has(extname(file).toLowerCase()));

  const result: WikiSyncResult = {
    dir,
    files: [],
    pages: 0,
    images: 0,
    links: 0,
    skipped: [],
    errors: [],
    totalChunks: 0,
  };
  const referencedImages = new Set<string>();
  const currentImageUrls = new Set<string>();

  for (const file of docs) {
    const rel = fileRel(dir, file);
    try {
      const info = statSync(file);
      if (info.size > UPLOAD_MAX_BYTES) {
        result.skipped.push(`${rel}（超过 16MB）`);
        continue;
      }
      const bytes = new Uint8Array(readFileSync(file));
      const hash = sha256(bytes);
      const existing = getWikiPage(kbId, rel);
      // 元文件标题规则变更过的旧库：标题仍为旧 H1 时重解析一次，让 title/wiki_path 等字段一致刷新。
      const metaTitleStale = META_FILE_NAMES.has(rel) && existing?.title !== pageName(rel);
      if (!options.force && existing && !existing.deleted_at && existing.content_hash === hash && !metaTitleStale) {
        // 图片记录在 page_metadata（saveWikiPage 的 pageMeta）；metadata_json 为旧结构，两者都兜底读取，
        // 否则未变化页面的图片 URL 进不了 currentImageUrls，会被对账误删（连带描述与分块）。
        markReferencedImages(
          [existing.page_metadata, existing.metadata_json].filter(Boolean).join("\n"),
          rel,
          dir,
          referencedImages,
          currentImageUrls,
          kbId,
          kb.project_id,
        );
        // 旧库补齐笔记属性：内容未变的 Markdown 页面若尚未记录 frontmatter，直接从文件补写，不重新解析。
        if (/\.(md|markdown)$/i.test(rel)) {
          backfillWikiPageFrontmatter(kbId, rel, existing.page_metadata, new TextDecoder().decode(bytes));
        }
        // 元文件（CLAUDE.md / README.md）只做页面展示，不参与检索：历史库已有分块时一并清掉，
        // 避免规则与索引文本稀释知识检索结果。
        if (META_FILE_NAMES.has(rel)) removeChunksBySource(kbId, rel);
        result.skipped.push(`${rel}（未变化）`);
        continue;
      }

      const parsed = await parseDocument(basename(file), bytes, "kb-import");
      const rawMarkdown = parsed.markdown;
      if (!rawMarkdown.trim()) {
        removeChunksBySource(kbId, rel);
        deleteWikiSource(kbId, rel);
        result.skipped.push(`${rel}（未解析出文本）`);
        continue;
      }

      const rewritten = rewriteImages(rawMarkdown, rel, dir, kbId, referencedImages);
      const title = META_FILE_NAMES.has(rel) ? pageName(rel) : titleFromMarkdown(rewritten.markdown, pageName(rel));
      const body = stripFrontmatter(rewritten.markdown);
      // 元文件（CLAUDE.md / README.md）只保留页面用于展示，不生成检索分块：
      // Wiki 才是唯一检索入口，规则与索引文本不应参与召回。
      const isMetaFile = META_FILE_NAMES.has(rel);
      const sections = isMetaFile ? [] : splitMarkdownSections(rewritten.markdown);
      if (!isMetaFile && !sections.length) {
        removeChunksBySource(kbId, rel);
        deleteWikiSource(kbId, rel);
        result.skipped.push(`${rel}（未解析出可检索内容）`);
        continue;
      }

      for (const image of rewritten.images) {
        currentImageUrls.add(image.url);
        upsertWikiImage({
          kbId,
          projectId: kb.project_id,
          sourceRef: rel,
          url: image.url,
          originalSrc: image.source ?? null,
          alt: image.alt ?? null,
        });
      }

      const imageBySource = new Map<string, ImageMeta>();
      for (const image of rewritten.images) {
        if (image.source) imageBySource.set(image.source, image);
        imageBySource.set(image.url, image);
      }

      // 页面内容变化：旧抽取缓存失效；分块按 source_ref 覆盖，chunk 引用记录回页面。
      removeChunksBySource(kbId, rel);
      run(`DELETE FROM kg_extractions WHERE kb_id = ? AND source_ref = ?`, [kbId, rel]);
      const chunkRefs: string[] = [];
      for (const section of sections) {
        const images: ImageMeta[] = [];
        const seenImages = new Set<string>();
        for (const ref of section.images) {
          const image = imageBySource.get(ref.src);
          if (image && !seenImages.has(image.url)) {
            seenImages.add(image.url);
            images.push(image);
          }
        }
        const chunkId = await addChunk({
          projectId: kb.project_id,
          knowledgeBaseId: kbId,
          sourceType: "wiki",
          sourceRef: rel,
          content: section.content,
          metadata: {
            page: rel,
            heading_path: section.headingPath,
            ...(images.length ? { images } : {}),
            ...(section.links.length
              ? { links: section.links.map((link) => ({ target: link.target, kind: link.kind, anchor: link.anchor })) }
              : {}),
          },
        });
        chunkRefs.push(chunkId);
      }

      saveWikiPage({
        kbId,
        projectId: kb.project_id,
        path: rel,
        title,
        content: body,
        summary: summarizeWikiContent(rewritten.markdown, title),
        aliases: aliasesFromMarkdown(rewritten.markdown),
        tags: tagsFromMarkdown(rewritten.markdown),
        frontmatter: parseFrontmatter(rewritten.markdown),
        sourceRefs: [`${rel}|${title}`],
        chunkRefs,
        contentHash: hash,
        metadata: {},
        pageMeta: {
          images: rewritten.images,
          parseEngine: parsed.engine,
          warnings: parsed.warnings,
        },
      });

      result.files.push({ file: rel, chunks: sections.length });
      result.totalChunks += sections.length;
      result.images += rewritten.images.length;
    } catch (err) {
      result.errors.push({ file: rel, error: (err as Error).message || "解析失败" });
    }
  }

  // 独立图片：没有页面引用时也导入，至少能按文件名/路径检索并在引用区展示。
  const currentImagePaths = new Set<string>();
  for (const file of imageFiles) {
    const rel = fileRel(dir, file);
    currentImagePaths.add(rel);
    if (referencedImages.has(file)) {
      // 图片已被页面引用：页面分块已携带图片 metadata，删除旧的独立图片分块避免重复。
      removeChunksBySource(kbId, rel);
      continue;
    }
    try {
      const info = statSync(file);
      if (info.size > UPLOAD_MAX_BYTES) {
        result.skipped.push(`${rel}（超过 16MB）`);
        continue;
      }
      const url = copyImageToUploads(file, kbId);
      currentImageUrls.add(url);
      upsertWikiImage({
        kbId,
        projectId: kb.project_id,
        sourceRef: rel,
        url,
        originalSrc: rel,
        alt: pageName(rel),
      });
      removeChunksBySource(kbId, rel);
      await addChunk({
        projectId: kb.project_id,
        knowledgeBaseId: kbId,
        sourceType: "image",
        sourceRef: rel,
        content: `图片：${pageName(rel)}\n路径：${rel}`,
        metadata: {
          page: rel,
          images: [{ url, alt: pageName(rel), source: rel }],
        },
      });
      result.files.push({ file: rel, chunks: 1 });
      result.totalChunks += 1;
      result.images += 1;
    } catch (err) {
      result.errors.push({ file: rel, error: (err as Error).message || "图片导入失败" });
    }
  }

  // 清理已删除的页面（软删除 + 分块清理，入链由链接重建统一刷新）。
  // Obsidian 语义：vault 文件是页面的唯一源头，文件不存在即页面已删除——
  // 人工创建/编辑的页面同样是 vault 文件，因此不再按 last_edit_source 豁免。
  const currentDocPaths = new Set(docs.map((file) => fileRel(dir, file)));
  for (const page of listWikiPages(kbId)) {
    if (currentDocPaths.has(page.path)) continue;
    removeChunksBySource(kbId, page.path);
    deleteWikiSource(kbId, page.path);
    result.skipped.push(`${page.path}（文件已删除，已清理）`);
  }
  const staleImages = all<{ source_ref: string }>(
    `SELECT DISTINCT source_ref FROM knowledge_chunks WHERE knowledge_base_id = ? AND source_type = 'image'`,
    [kbId],
  );
  for (const row of staleImages) {
    if (!currentImagePaths.has(row.source_ref)) removeChunksBySource(kbId, row.source_ref);
  }
  // 清理已不存在的图片索引与对应描述分块（图片内容变化会生成新 URL，旧记录随之删除）。
  for (const row of listImageUrls(kbId)) {
    if (currentImageUrls.has(row.url)) continue;
    deleteWikiImage(kbId, row.url);
    removeChunksBySource(kbId, captionChunkRef(row.source_ref, row.url));
  }

  // 旧库字段回填 + 重建页面链接（out_links/in_links + wiki_links 索引）。
  ensureWikiBackfill(kbId);
  const rebuilt = rebuildWikiPageLinks(kbId);
  result.pages = listWikiPages(kbId).length;
  result.links = rebuilt.links;
  // 用现有抽取缓存重建图谱（不调用模型）：删除页面的节点/边会随之消失，变更页面等待重新抽取。
  try {
    rebuildKnowledgeGraph(kbId);
  } catch (err) {
    console.warn("[knowledge-sync] 图谱重建失败:", (err as Error).message);
  }
  // 异步自动构建：同步（含手动同步按钮）总是挂号后台图谱重建，全缓存来源秒级跳过后仍会重算节点/边。
  // 初始化编排会自行串行执行图谱与图片描述，传 skipAutoHooks 避免同一任务被并发触发。
  if (!options.skipAutoHooks) {
    result.graphAutoBuild = scheduleAutoGraphBuild(kbId, { force: true });
    // 异步自动描述：轻量同步只补未描述图片（缓存命中跳过）；强制重建忽略既有描述全部重跑。
    result.imageAutoCaption = scheduleAutoCaption(kbId, { force: !!options.force });
  }
  return result;
}

/** 为内容未变化但缺少 frontmatter 记录的页面补写笔记属性（不变更版本与正文）。 */
function backfillWikiPageFrontmatter(kbId: string, rel: string, pageMetadata: string | null, text: string): void {
  let meta: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(pageMetadata || "{}") as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) meta = parsed as Record<string, unknown>;
  } catch {
    /* 损坏的 metadata 视为空 */
  }
  if (meta.frontmatter) return;
  const frontmatter = parseFrontmatter(text);
  if (!Object.keys(frontmatter).length) return;
  meta.frontmatter = frontmatter;
  const tags = tagsFromMarkdown(text);
  if (tags.length) meta.tags = tags;
  run(`UPDATE wiki_pages SET page_metadata = ? WHERE kb_id = ? AND path = ?`, [JSON.stringify(meta), kbId, rel]);
}

/** 未变化页面跳过解析时，仍要从上次的 metadata 中恢复它引用的图片，避免独立图片分块重复生成。 */
function markReferencedImages(
  metadataJson: string | null,
  pageRel: string,
  root: string,
  referenced: Set<string>,
  currentUrls: Set<string>,
  kbId: string,
  projectId: string | null,
): void {
  if (!metadataJson) return;
  try {
    // 传入的可能是两段 JSON 拼接（page_metadata + 旧 metadata_json）：逐段解析，合并各段的 images
    const imageLists = metadataJson
      .split("\n")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        try {
          return JSON.parse(part) as { images?: unknown };
        } catch {
          return null;
        }
      })
      .filter((meta): meta is { images?: unknown } => !!meta && Array.isArray(meta.images));
    if (!imageLists.length) return;
    for (const item of imageLists.flatMap((meta) => meta.images as unknown[])) {
      if (!item || typeof item !== "object") continue;
      const image = item as { source?: unknown; url?: unknown; alt?: unknown };
      const url = typeof image.url === "string" ? image.url : "";
      const source = typeof image.source === "string" ? image.source : "";
      const alt = typeof image.alt === "string" ? image.alt : null;
      if (!url) continue;
      currentUrls.add(url);
      // 兼容早期已同步的库：未变化页面也补写 wiki_images，后续才能生成图片描述。
      upsertWikiImage({ kbId, projectId, sourceRef: pageRel, url, originalSrc: source || null, alt });
      if (!source) continue;
      const local = resolveLocalImage(root, pageRel, source);
      if (local) referenced.add(local);
    }
  } catch {
    /* 旧数据或损坏 metadata 忽略 */
  }
}
