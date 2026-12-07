// 知识库存储区（Project-owned vault store）：
// 用户选择本地目录后，不再把知识库直接绑定在项目外部的绝对路径上，而是先把目录内容复制进
// 项目内的受控存储区，再以「项目内相对路径」绑定。这样项目整体搬迁/目录改名都不会让知识库失效，
// 也不会因为用户后来移动了原始资料而丢掉索引来源。
//
// 目录布局：<项目根>/data/wiki/<知识库目录名>/（与 uploads.ts 的 data/uploads 并列，可用 KB_STORE_ROOT 覆盖）。
// 约定：
// - 只复制内容，不删除、不改写源目录；
// - 跳过版本控制/依赖/系统缓存目录（.git、node_modules 等）与符号链接（防止越界与环）；
// - 复制有硬上限（文件数 / 总体积 / 深度），超出时显式报错，不做「静默少复制」。

import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

export const KB_STORE_ROOT_ENV = "KB_STORE_ROOT";
const DEFAULT_STORE_ROOT = "data/wiki";

/** 单次复制的硬上限：测试用例知识库以文档为主，超过这个量级通常是选错了目录。 */
export const KB_STORE_MAX_FILES = 2000;
export const KB_STORE_MAX_BYTES = 300 * 1024 * 1024;
export const KB_STORE_MAX_DEPTH = 8;

/** 不作为知识内容的目录：版本控制、依赖、构建产物、系统/编辑器缓存。 */
const SKIP_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  ".next",
  "dist",
  "build",
  ".obsidian",
  ".trash",
  ".idea",
  ".vscode",
  "__pycache__",
  ".venv",
  "venv",
  ".cache",
]);

const SKIP_FILES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

/** 知识库存储根目录（绝对路径）。 */
export function kbStoreRoot(): string {
  const configured = process.env[KB_STORE_ROOT_ENV]?.trim() || DEFAULT_STORE_ROOT;
  return isAbsolute(configured) ? resolve(configured) : resolve(process.cwd(), configured);
}

/** 目标目录相对项目根的路径；在项目外（自定义 KB_STORE_ROOT 指到外部）时退回绝对路径。 */
export function storePathFor(dirAbs: string): string {
  const rel = relative(process.cwd(), dirAbs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return dirAbs;
  return rel.split(sep).join("/");
}

/** 路径是否位于存储区内（含根目录自身）。 */
export function isInsideKbStore(pathAbs: string): boolean {
  const root = kbStoreRoot();
  const rel = relative(root, resolve(pathAbs));
  if (rel === "") return true;
  return !rel.startsWith("..") && !isAbsolute(rel);
}

/** 目录名净化：去掉路径分隔符与文件系统保留字符，避免建库名直接当目录名时越界或失败。 */
export function sanitizeDirName(input: string): string {
  const cleaned = input
    .replace(/[/\\:*?"<>|\u0000-\u001f]/g, "-")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+|[.\s]+$/g, "")
    .trim()
    .slice(0, 60);
  return cleaned || "kb";
}

/** 归一化用户选中的目录：去尾部斜杠并解析为绝对路径。 */
export function normalizeSourceDir(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) throw new Error("未选择目录");
  return resolve(trimmed.replace(/[/\\]+$/, ""));
}

export interface SourceScan {
  files: number;
  bytes: number;
  /** 被规则跳过的条目（相对路径），用于在确认弹窗里如实说明。 */
  skipped: string[];
}

/** 逐文件遍历源目录：visit 处理文件，onSkip 记录被规则跳过的条目。 */
type FileVisitor = (absFile: string, relPath: string, size: number) => void;
type SkipVisitor = (absEntry: string, relPath: string) => void;

function walkSource(srcRoot: string, visit: FileVisitor, onSkip?: SkipVisitor): void {
  let files = 0;
  let bytes = 0;
  const stack: Array<{ dir: string; depth: number }> = [{ dir: srcRoot, depth: 0 }];
  while (stack.length) {
    const { dir, depth } = stack.pop()!;
    if (depth > KB_STORE_MAX_DEPTH) {
      throw new Error(`目录层级超过 ${KB_STORE_MAX_DEPTH} 层，请选择更聚焦的目录`);
    }
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      onSkip?.(dir, relative(srcRoot, dir).split(sep).join("/") || ".");
      continue; // 无权限的目录跳过，不影响其余内容
    }
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      const rel = relative(srcRoot, abs).split(sep).join("/");
      // 不跟随符号链接：既防止越界读取，也避免目录环导致无限递归。
      if (entry.isSymbolicLink()) {
        onSkip?.(abs, rel);
        continue;
      }
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) {
          onSkip?.(abs, rel);
          continue;
        }
        stack.push({ dir: abs, depth: depth + 1 });
        continue;
      }
      if (!entry.isFile() || SKIP_FILES.has(entry.name) || entry.name.startsWith(".")) {
        onSkip?.(abs, rel);
        continue;
      }
      let size = 0;
      try {
        size = statSync(abs).size;
      } catch {
        onSkip?.(abs, rel);
        continue;
      }
      files += 1;
      bytes += size;
      if (files > KB_STORE_MAX_FILES) {
        throw new Error(`文件数超过 ${KB_STORE_MAX_FILES} 个，请选择更聚焦的目录（可先整理后再试）`);
      }
      if (bytes > KB_STORE_MAX_BYTES) {
        throw new Error(`目录体积超过 ${Math.round(KB_STORE_MAX_BYTES / 1024 / 1024)} MB，请选择更小的目录`);
      }
      visit(abs, rel, size);
    }
  }
}

/** 只扫描不落盘：确认弹窗据此展示待复制规模，并提前拦住超限目录。 */
export function scanSourceDir(srcDir: string): SourceScan {
  let files = 0;
  let bytes = 0;
  const skipped: string[] = [];
  walkSource(
    srcDir,
    (_abs, _rel, size) => {
      files += 1;
      bytes += size;
    },
    (_abs, rel) => {
      if (skipped.length < 20) skipped.push(rel);
    },
  );
  return { files, bytes, skipped };
}

/** 存储区根目录下的已占用目录名（磁盘现状）。 */
function storedDirNames(): Set<string> {
  const root = kbStoreRoot();
  try {
    return new Set(readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name));
  } catch {
    return new Set();
  }
}

/** 在存储区内分配一个不冲突的目录名：`名称`、`名称-2`、`名称-3`…… */
export function allocateStoreDirName(preferred: string, taken: Iterable<string> = []): string {
  const used = new Set<string>([...storedDirNames(), ...taken]);
  const base = sanitizeDirName(preferred);
  if (!used.has(base)) return base;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base}-${i}`;
    if (!used.has(candidate)) return candidate;
  }
  throw new Error("存储目录重名过多，请换一个知识库名称");
}

export type KbStorageMode = "copy" | "adopt";

export interface KbStoragePlan {
  /** 用户选择的源目录（绝对路径）。adopt 模式下即为最终绑定目录。 */
  sourceDir: string;
  /** 知识库名称（已按调用方规则去重）。 */
  name: string;
  /** 存储区内的目录名；adopt 模式下为源目录本身的名称。 */
  dirName: string;
  /** 复制目标绝对路径；adopt 模式为 null（不复制）。 */
  targetDir: string | null;
  /** 写入 knowledge_bases.path 的路径（项目内相对路径优先）。 */
  storePath: string;
  /** copy=复制进存储区；adopt=源目录已在存储区内，直接绑定。 */
  mode: KbStorageMode;
  files: number;
  bytes: number;
  /** 被跳过的条目说明（符号链接/超限文件等）。 */
  skipped: string[];
}

/**
 * 规划一次「选择目录 → 入库」：源目录已在存储区内则直接绑定（避免自我复制），
 * 否则扫描规模并分配唯一目录名。超限目录在此阶段即报错，不产生任何写操作。
 */
export function planKbStorage(sourceDir: string, options: { name: string; takenDirNames?: Iterable<string> }): KbStoragePlan {
  const src = normalizeSourceDir(sourceDir);
  let info;
  try {
    info = statSync(src);
  } catch {
    throw new Error(`所选目录不可用：${src}`);
  }
  if (!info.isDirectory()) throw new Error("所选路径不是文件夹");

  const root = kbStoreRoot();
  if (resolve(src) === resolve(root)) {
    throw new Error("不能直接选择知识库存储根目录，请选择其中的具体文件夹");
  }

  const scan = scanSourceDir(src);

  if (isInsideKbStore(src)) {
    // 已在存储区：不再复制，直接以现有目录绑定。
    return {
      sourceDir: src,
      name: options.name,
      dirName: basename(src),
      targetDir: null,
      storePath: storePathFor(src),
      mode: "adopt",
      files: scan.files,
      bytes: scan.bytes,
      skipped: scan.skipped,
    };
  }

  const dirName = allocateStoreDirName(options.name, options.takenDirNames);
  const targetDir = join(root, dirName);
  return {
    sourceDir: src,
    name: options.name,
    dirName,
    targetDir,
    storePath: storePathFor(targetDir),
    mode: "copy",
    files: scan.files,
    bytes: scan.bytes,
    skipped: scan.skipped,
  };
}

/** 执行复制（只读源目录）。目标必须位于存储区内且尚未存在，避免误覆盖。 */
export function copyIntoStore(plan: KbStoragePlan): { dir: string; files: number; bytes: number } {
  if (plan.mode !== "copy" || !plan.targetDir) {
    throw new Error("该目录无需复制");
  }
  const target = plan.targetDir;
  if (!isInsideKbStore(target)) throw new Error("目标目录不在知识库存储区内");
  if (existsSync(target)) throw new Error(`目标目录已存在：${storePathFor(target)}`);

  mkdirSync(target, { recursive: true });
  let files = 0;
  let bytes = 0;
  try {
    walkSource(plan.sourceDir, (abs, rel, size) => {
      const dest = join(target, rel);
      mkdirSync(join(dest, ".."), { recursive: true });
      copyFileSync(abs, dest);
      files += 1;
      bytes += size;
    });
  } catch (err) {
    // 复制途中出错（磁盘满/权限/超限）：清掉半成品，避免留下残缺知识库。
    removeStoreDir(target);
    throw err;
  }
  return { dir: target, files, bytes };
}

/** 在存储区内创建一个空目录（新建知识库时分配本地 wiki 目录）。 */
export function createStoreDir(preferred: string, taken: Iterable<string> = []): { dir: string; dirName: string; storePath: string } {
  const root = kbStoreRoot();
  const dirName = allocateStoreDirName(preferred, taken);
  const dir = join(root, dirName);
  if (existsSync(dir)) throw new Error(`存储目录已存在：${storePathFor(dir)}`);
  mkdirSync(dir, { recursive: true });
  return { dir, dirName, storePath: storePathFor(dir) };
}

/** 删除存储区内的目录（仅用于回滚本次刚创建的副本）。越界路径一律拒绝。 */
/**
 * 删除存储区内的目录。返回是否真的删除（路径越界、根目录自身或删除失败均返回 false）。
 * 只处理 kbStoreRoot 内的路径，外部源目录绝不受影响。
 */
export function removeStoreDir(dirAbs: string): boolean {
  const target = resolve(dirAbs);
  if (!isInsideKbStore(target) || target === resolve(kbStoreRoot())) return false;
  try {
    rmSync(target, { recursive: true, force: true });
    return true;
  } catch {
    /* 回滚清理失败不影响主流程，目录残留可手动处理 */
    return false;
  }
}
