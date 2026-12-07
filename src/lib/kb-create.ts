// 「选择本地文件夹 → 新建知识库」的服务端实现：
// 复制进项目存储区 → 建知识库记录 → 执行初始化编排（规则索引 / 拆分同步 / 图片描述 / 图谱）。
// Server Action 与 /api/kb-create SSE 路由共用，保证两条入口行为一致。

import { basename, isAbsolute } from "node:path";
import { readdirSync } from "node:fs";
import { allKnowledgeOptions, createKnowledgeBase, listKnowledgeBasePaths } from "./queries";
import { deleteKnowledgeBaseData } from "./knowledge";
import {
  createStoreDir,
  kbStoreRoot,
  normalizeSourceDir,
  planKbStorage,
  removeStoreDir,
  storePathFor,
} from "./kb-store";
import { bootstrapKnowledgeBase, type KbBootstrapProgress } from "./kb-bootstrap";
import { ensureKbDescription } from "./kb-summary";
import { SYNC_MAX_FILES } from "./knowledge-sync";

export interface CreateKnowledgeBaseFromFolderResult {
  id: string;
  name: string;
  /** 绑定目录（项目内相对路径优先，如 data/wiki/<目录名>）。 */
  path: string;
  /** 本次创建的载体文件（已存在或目录非空时为 null）。 */
  createdFile: string | null;
  /** 内容来源目录（用户选择的原始目录，只读，不复制）。 */
  sourcePath: string;
  /** 源目录扫描结果；原文不再复制进库，仅用于提示解析规模。 */
  sourceFiles: { files: number; bytes: number };
  /** 兼容字段：新流程不再复制原文，恒为 null。 */
  copied: { files: number; bytes: number } | null;
  /** 需要告知用户的附加信息（如复制量超出单次同步上限）。 */
  notice?: string;
  /** 初始化各阶段结果摘要。 */
  bootstrap: {
    via: "skill" | "template" | "existing";
    pages: number;
    /** 由源目录解析生成的 Wiki 模块页数量。 */
    wikiPages: number;
    /** 挂载到模块页的原型图 / 配图数量。 */
    wikiImages: number;
    chunks: number;
    links: number;
    images: number;
    captioned: number;
    fallback: number;
    nodes: number;
    edges: number;
    warnings: string[];
  };
}

export type PickedFolderInfo =
  | { kind: "existing"; id: string; path: string; name: string }
  | {
      kind: "new";
      /** 用户选择的源目录（绝对路径）。 */
      path: string;
      name: string;
      /** 项目内存储位置（绝对路径）；adopt 模式下与 path 相同。 */
      targetDir: string;
      /** 存储位置的展示路径（相对项目根，如 data/wiki/共享巴士）。 */
      storePath: string;
      /** copy=复制进存储区；adopt=源目录已在存储区内，直接绑定。 */
      mode: "copy" | "adopt";
      fileCount: number;
      totalBytes: number;
      /** 被规则跳过的条目（符号链接 / 依赖与缓存目录等），最多 20 条。 */
      skipped: string[];
      /** 项目知识库存储区（展示用）。 */
      storeRoot: string;
    };

const trimSlash = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "");

/** 知识库名称去重：同名时追加序号，避免「不同目录同名文件夹」直接失败。 */
export function uniqueKbName(candidate: string): string {
  const existing = new Set(allKnowledgeOptions().map((kb) => kb.name));
  const base = candidate.trim().slice(0, 60) || "新建知识库";
  if (!existing.has(base)) return base;
  for (let i = 2; i < 1000; i += 1) {
    const next = `${base} (${i})`;
    if (!existing.has(next)) return next;
  }
  throw new Error("同名知识库过多，请先整理现有知识库");
}

/** 已被知识库占用的存储目录名（保证新副本目录不撞名）。 */
export function takenStoreDirNames(): string[] {
  return listKnowledgeBasePaths()
    .map((kb) => (kb.path ?? "").replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? "")
    .filter(Boolean);
}

/** 按来源目录查找已建的知识库：优先 source_path，其次兼容历史「直接绑定绝对路径」的记录。 */
export function findKbBySource(sourceAbs: string) {
  const target = trimSlash(sourceAbs);
  return listKnowledgeBasePaths().find((kb) => {
    if (kb.source_path && trimSlash(kb.source_path) === target) return true;
    const bound = (kb.path ?? "").trim();
    return isAbsolute(bound) && trimSlash(bound) === target;
  });
}

/** 选择目录后的「复制计划」：已建过知识库的来源目录返回现有知识库，新目录给出复制规模。 */
export function planPickedFolder(sourceInput: string): PickedFolderInfo {
  const source = normalizeSourceDir(sourceInput);
  const existing = findKbBySource(source);
  if (existing) {
    return { kind: "existing", id: existing.id, path: existing.path ?? source, name: existing.name };
  }
  const name = uniqueKbName(basename(source));
  const plan = planKbStorage(source, { name, takenDirNames: takenStoreDirNames() });
  return {
    kind: "new",
    path: plan.sourceDir,
    name: plan.name,
    targetDir: plan.targetDir ?? plan.sourceDir,
    storePath: plan.storePath,
    mode: plan.mode,
    fileCount: plan.files,
    totalBytes: plan.bytes,
    skipped: plan.skipped,
    storeRoot: storePathFor(kbStoreRoot()),
  };
}

/** 取源目录的一级主题名（目录优先，其次文档名），用于生成简短介绍。 */
function topLevelTopics(source: string, max = 3): string[] {
  try {
    const entries = readdirSync(source, { withFileTypes: true });
    const dirs = entries
      .filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules")
      .map((e) => e.name);
    if (dirs.length) return dirs.slice(0, max);
    return entries
      .filter((e) => e.isFile() && !e.name.startsWith("."))
      .map((e) => e.name.replace(/\.[^.]+$/, ""))
      .slice(0, max);
  } catch {
    return [];
  }
}

/** 知识库简介兜底：索引尚未建立时按源目录主题概述，150 字以内，不写本机绝对路径。 */
const KB_INTRO_LIMIT = 150;
function buildKbIntro(source: string, files: number): string {
  const topics = topLevelTopics(source);
  const body = topics.length
    ? `共收录 ${files} 个文档，覆盖 ${topics.join("、")} 等业务资料`
    : `共收录 ${files} 个业务文档`;
  const intro = `${body}，供生成测试用例时检索引用。`;
  return intro.length > KB_INTRO_LIMIT ? `${intro.slice(0, KB_INTRO_LIMIT - 1)}…` : intro;
}

/**
 * 确认后创建知识库：新建库内骨架目录并登记源目录（原文不复制、只读解析），建记录并执行初始化。
 * 初始化失败时回滚知识库记录，并删除本次新建的空骨架目录。
 */export async function createKnowledgeBaseFromFolder(
  pathInput: string,
  options: { onProgress?: (event: KbBootstrapProgress) => void } = {},
): Promise<CreateKnowledgeBaseFromFolderResult> {
  const emit = options.onProgress ?? (() => {});
  const source = normalizeSourceDir(pathInput);
  // 选择与确认之间可能已被另一次创建占用同一来源目录。
  const duplicated = findKbBySource(source);
  if (duplicated) throw new Error(`该目录已用于知识库「${duplicated.name}」，请直接引用该知识库`);

  const name = uniqueKbName(basename(source));
  const plan = planKbStorage(source, { name, takenDirNames: takenStoreDirNames() });
  const sourceFiles = { files: plan.files, bytes: plan.bytes };

  let dirPath: string;
  let createdStoreDir: string | null = null;
  if (plan.mode === "adopt") {
    // 源目录已在项目存储区内：直接作为库根，骨架建在其内（不改动已有文件）。
    dirPath = plan.storePath;
    emit({ phase: "copy", label: "目录已在项目存储区，直接创建骨架", done: sourceFiles.files, total: sourceFiles.files });
  } else {
    emit({ phase: "copy", label: "正在创建知识库目录骨架", done: 0, total: sourceFiles.files });
    const store = createStoreDir(name, takenStoreDirNames());
    dirPath = store.storePath;
    createdStoreDir = store.dir;
    emit({ phase: "copy", label: "目录已创建，原文不复制", done: sourceFiles.files, total: sourceFiles.files });
  }

  try {
    const initialDescription = `${buildKbIntro(source, sourceFiles.files)}\n知识库目录：${dirPath}`;
    const kbId = createKnowledgeBase({
      project_id: null,
      name,
      description: initialDescription,
      category: "local-wiki",
      path: dirPath,
      source_path: source,
    });

    let bootstrap;
    try {
      bootstrap = await bootstrapKnowledgeBase(kbId, { sourceDir: source, onProgress: emit });
      // 索引完成后用已入库的功能模块页面生成业务介绍，替换目录主题兜底文案。
      ensureKbDescription({ id: kbId, path: dirPath, description: initialDescription });
    } catch (err) {
      deleteKnowledgeBaseData(kbId);
      throw err;
    }

    const notice =
      plan.mode === "adopt"
        ? "源目录已在项目存储区内，已直接作为知识库根目录；目录内已有文件会按原路径解析，建议整理为 Raw/ 与 Wiki/ 结构。"
        : sourceFiles.files > SYNC_MAX_FILES
          ? `源目录共 ${sourceFiles.files} 个文件，单次最多解析 ${SYNC_MAX_FILES} 个，其余可分批重新初始化`
          : undefined;

    return {
      id: kbId,
      name,
      path: dirPath,
      createdFile: bootstrap.scaffold.indexCreated ? "README.md" : null,
      sourcePath: source,
      sourceFiles,
      copied: null,
      notice,
      bootstrap: {
        via: bootstrap.via,
        pages: bootstrap.contentPages,
        wikiPages: bootstrap.wiki.pages,
        wikiImages: bootstrap.wiki.images,
        chunks: bootstrap.sync.totalChunks,
        links: bootstrap.sync.links,
        images: bootstrap.sync.images,
        captioned: bootstrap.captions.captioned,
        fallback: bootstrap.captions.fallback,
        nodes: bootstrap.graph.nodes,
        edges: bootstrap.graph.edges,
        warnings: bootstrap.warnings,
      },
    };
  } catch (err) {
    if (createdStoreDir) removeStoreDir(createdStoreDir);
    throw err;
  }
}
