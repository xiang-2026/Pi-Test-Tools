// 解析引擎注册表与前置限制检查（借鉴 Cherry Studio fileProcessing 的「只读引擎条目 + 调用方路由」模式）。
// 每个引擎声明支持格式、输入上限等元信息（只读常量，env 可覆盖部分数值）；派发前先做 precheck，
// 把注定失败的任务（格式不支持 / 超限）在进入长超时流程（MinerU 精准解析可达数分钟）之前拒绝，
// 由调用方决定回退链（MinerU → MarkItDown）并把原因写入 warnings。

import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { extensionOf, type ParseEngine } from "./common";
import { MINERU_AGENT_EXT, MINERU_AGENT_MAX_BYTES, MINERU_AGENT_MAX_PAGES, MINERU_EXT, type MinerUMode } from "./mineru";
import type { ParseMethod } from "./scopes";

function envInt(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export interface ParseEngineDescriptor {
  id: ParseEngine;
  label: string;
  /** 支持的扩展名（小写，不含点）。 */
  inputs: ReadonlySet<string>;
  /** 输入大小上限（字节）。 */
  maxInputBytes: number;
  /** PDF 页数上限；null 表示不限。 */
  maxInputPages: number | null;
  requiresApiKey: boolean;
}

/** MarkItDown 支持的格式（microsoft/markitdown 官方列表；不含旧版二进制 Office）。 */
export const MARKITDOWN_EXT: ReadonlySet<string> = new Set([
  "pdf",
  "docx",
  "xlsx",
  "pptx",
  "html",
  "htm",
  "epub",
  "msg",
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "bmp",
  "zip",
]);

export const MARKITDOWN_MAX_BYTES = envInt(process.env.PARSE_MARKITDOWN_MAX_BYTES, 50 * 1024 * 1024);
export const MINERU_PRECISE_MAX_BYTES = envInt(process.env.PARSE_MINERU_MAX_BYTES, 200 * 1024 * 1024);
export const MINERU_PRECISE_MAX_PAGES = envInt(process.env.PARSE_MINERU_MAX_PAGES, 600);

export const PARSE_ENGINES: Record<Exclude<ParseEngine, "local">, ParseEngineDescriptor> = {
  markitdown: {
    id: "markitdown",
    label: "MarkItDown",
    inputs: MARKITDOWN_EXT,
    maxInputBytes: MARKITDOWN_MAX_BYTES,
    maxInputPages: null,
    requiresApiKey: false,
  },
  mineru: {
    id: "mineru",
    label: "MinerU",
    inputs: MINERU_EXT,
    maxInputBytes: MINERU_PRECISE_MAX_BYTES,
    maxInputPages: MINERU_PRECISE_MAX_PAGES,
    requiresApiKey: true,
  },
};

const formatSize = (bytes: number) =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;

/** 统计 PDF 页数；解析失败（加密 / 损坏）时返回 null，由调用方跳过页数检查。 */
export async function countPdfPages(bytes: Uint8Array): Promise<number | null> {
  try {
    // pdfjs 会把 data 的 ArrayBuffer transfer 给 worker（原视图直接置空），
    // 这里只做页数探测，必须传副本，避免后续 MinerU 上传 / 本地回退拿到 0 字节。
    const loadingTask = getDocument({ data: bytes.slice(), useSystemFonts: false, disableFontFace: true, verbosity: 0 });
    const doc = await loadingTask.promise;
    const numPages = doc.numPages;
    await loadingTask.destroy();
    return numPages;
  } catch {
    return null;
  }
}

export interface PrecheckResult {
  ok: boolean;
  /** 不通过的原因（已面向用户，可直接写入 warnings）。 */
  reason?: string;
  /** PDF 页数（仅 PDF 且能解析时返回）。 */
  pages?: number;
}

/**
 * 派发前置检查：格式是否支持、大小 / 页数是否超限。
 * mineruMode 来自 getMinerUConfig()——precise 与 agent 的格式与上限不同。
 */
export async function precheckDocument(
  name: string,
  bytes: Uint8Array,
  method: ParseMethod,
  mineruMode: MinerUMode,
): Promise<PrecheckResult> {
  const ext = extensionOf(name);
  const sizeLabel = formatSize(bytes.byteLength);

  if (method === "markitdown") {
    const engine = PARSE_ENGINES.markitdown;
    if (!engine.inputs.has(ext)) {
      return { ok: false, reason: `MarkItDown 不支持 .${ext || "未知"} 格式` };
    }
    if (bytes.byteLength > engine.maxInputBytes) {
      return { ok: false, reason: `文件 ${sizeLabel} 超过 MarkItDown ${formatSize(engine.maxInputBytes)} 上限` };
    }
    return { ok: true };
  }

  if (method === "mineru") {
    if (mineruMode === "agent") {
      if (!MINERU_AGENT_EXT.has(ext)) {
        return { ok: false, reason: `轻量解析不支持 .${ext || "未知"} 格式（配置 Token 可使用精准解析）` };
      }
      if (bytes.byteLength > MINERU_AGENT_MAX_BYTES) {
        return {
          ok: false,
          reason: `文件 ${sizeLabel} 超过轻量解析 10MB 限制（配置 Token 可使用精准解析）`,
        };
      }
    } else {
      const engine = PARSE_ENGINES.mineru;
      if (!engine.inputs.has(ext)) {
        return { ok: false, reason: `MinerU 不支持 .${ext || "未知"} 格式` };
      }
      if (bytes.byteLength > engine.maxInputBytes) {
        return {
          ok: false,
          reason: `文件 ${sizeLabel} 超过精准解析 ${formatSize(engine.maxInputBytes)} 上限`,
        };
      }
    }
    // PDF 前置页数检查：在提交云端任务前拒绝，避免消耗完等待预算后才由服务端报错
    if (ext === "pdf") {
      const pages = await countPdfPages(bytes);
      if (pages !== null) {
        const limit = mineruMode === "agent" ? MINERU_AGENT_MAX_PAGES : MINERU_PRECISE_MAX_PAGES;
        if (pages > limit) {
          return {
            ok: false,
            pages,
            reason: `PDF 共 ${pages} 页，超过${mineruMode === "agent" ? "轻量解析 20 页" : `精准解析 ${limit} 页`}限制`,
          };
        }
        return { ok: true, pages };
      }
    }
    return { ok: true };
  }

  return { ok: true };
}
