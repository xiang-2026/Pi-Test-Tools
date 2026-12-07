// 图片描述：调用当前激活模型的视觉能力，为 wiki 图片生成测试相关描述；
// 模型不支持图片/调用失败时回退到 alt/文件名，并缓存结果避免重复请求。
// 描述写入 image_caption 分块，参与现有文本向量检索；图片 URL 保留在 metadata 中供 UI 展示。

import { readFile, stat } from "node:fs/promises";
import { all, nowIso } from "./db";
import { chatComplete, getLlmConfig, type LlmConfig, type LlmMessage } from "./agent/provider";
import { addChunk, removeChunksBySource } from "./knowledge";
import {
  IMAGE_CAPTION_VERSION,
  captionChunkRef,
  imageCount,
  listImages,
  setImageCaption,
  type WikiImageRow,
} from "./knowledge-images";
import { pageName } from "./knowledge-wiki";
import { contentTypeFor, resolveUploadPath } from "./uploads";

export interface ImageCaptionBatchResult {
  configured: boolean;
  total: number;
  done: number;
  /** 本批写入描述（含替代文本）的图片数。 */
  processed: number;
  /** 本批已有可用缓存而跳过的图片数。 */
  skipped: number;
  /** 本批使用替代文本的图片数。 */
  fallback: number;
  errors: Array<{ url: string; error: string }>;
  finished: boolean;
}

function fallbackCaption(image: WikiImageRow): string {
  return (image.alt?.trim() || pageName(image.source_ref) || "图片").slice(0, 120);
}

/** 把站内图片转成 data URL；外部图片直接交给模型，data URI 原样使用。 */
async function imageForVision(url: string): Promise<string | null> {
  if (/^https?:\/\//i.test(url) || url.startsWith("data:image/")) return url;
  if (!url.startsWith("/api/files/")) return null;
  const segments = url
    .slice("/api/files/".length)
    .split("/")
    .filter(Boolean)
    .map((segment) => decodeURIComponent(segment));
  const path = resolveUploadPath(segments);
  if (!path) return null;
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > 6 * 1024 * 1024) return null;
    const bytes = await readFile(path);
    return `data:${contentTypeFor(path)};base64,${bytes.toString("base64")}`;
  } catch {
    return null;
  }
}

async function captionOne(
  image: WikiImageRow,
  cfg: LlmConfig,
  visionEnabled: boolean,
): Promise<{ caption: string; model: string; fallback: boolean }> {
  const fallback = fallbackCaption(image);
  const fallbackModel = `fallback:${cfg.model}`;
  if (!visionEnabled) return { caption: fallback, model: fallbackModel, fallback: true };

  try {
    const dataUrl = await imageForVision(image.url);
    if (!dataUrl) return { caption: fallback, model: fallbackModel, fallback: true };
    const context = `页面：${image.source_ref}${image.alt ? `\n图片替代文本：${image.alt}` : ""}`;
    const messages: LlmMessage[] = [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: `你是测试知识库助手。请用中文描述这张图对测试有用的信息：图中文字、字段、状态、流程、入口。不要编造图中没有的内容。输出 1-3 句纯文本。\n${context}`,
          },
          { type: "image_url", image_url: { url: dataUrl } },
        ],
      },
    ];
    const result = await chatComplete(messages, undefined, cfg, { jsonMode: false });
    const caption = result.text.trim().replace(/\s+/g, " ").slice(0, 500);
    if (!caption) throw new Error("模型未返回图片描述");
    return { caption, model: cfg.model, fallback: false };
  } catch (err) {
    console.warn("[image-caption] 视觉描述失败，回退替代文本:", (err as Error).message);
    return { caption: fallback, model: fallbackModel, fallback: true };
  }
}

/**
 * 分批生成图片描述：每次处理 offset 起的 limit 张图片，写入 caption 并重建对应的 image_caption 分块。
 * 前端循环调用直到 finished；模型不支持视觉时本批剩余图片直接使用替代文本，避免反复失败。
 */
export async function captionImagesBatch(
  kbId: string,
  offset: number,
  limit = 3,
  options: { force?: boolean } = {},
): Promise<ImageCaptionBatchResult> {
  const total = imageCount(kbId);
  const cfg = getLlmConfig();
  if (!cfg.configured) {
    return {
      configured: false,
      total,
      done: Math.min(total, Math.max(0, Math.floor(offset))),
      processed: 0,
      skipped: 0,
      fallback: 0,
      errors: [],
      finished: false,
    };
  }

  const safeOffset = Math.max(0, Math.floor(offset));
  const safeLimit = Math.min(8, Math.max(1, Math.floor(limit)));
  const images = listImages(kbId, safeOffset, safeLimit);
  const expectedVisionModel = cfg.model;
  const expectedFallbackModel = `fallback:${cfg.model}`;

  let processed = 0;
  let skipped = 0;
  let fallback = 0;
  let visionEnabled = true;
  const errors: Array<{ url: string; error: string }> = [];

  for (const image of images) {
    if (
      !options.force &&
      image.caption &&
      image.caption_version === IMAGE_CAPTION_VERSION &&
      (image.caption_model === expectedVisionModel || image.caption_model === expectedFallbackModel)
    ) {
      skipped += 1;
      continue;
    }
    try {
      const result = await captionOne(image, cfg, visionEnabled);
      if (result.fallback) visionEnabled = false;
      setImageCaption(kbId, image.url, result.caption, result.model);

      const ref = captionChunkRef(image.source_ref, image.url);
      removeChunksBySource(kbId, ref);
      await addChunk({
        projectId: image.project_id,
        knowledgeBaseId: kbId,
        sourceType: "image_caption",
        sourceRef: ref,
        content: `图片描述：${result.caption}\n页面：${image.source_ref}${image.alt ? `\n图片替代文本：${image.alt}` : ""}`,
        metadata: {
          page: image.source_ref,
          images: [{ url: image.url, alt: image.alt ?? undefined, caption: result.caption }],
        },
      });
      processed += 1;
      if (result.fallback) fallback += 1;
    } catch (err) {
      errors.push({ url: image.url, error: (err as Error).message || "生成失败" });
    }
  }

  const done = Math.min(total, safeOffset + images.length);
  return {
    configured: true,
    total,
    done,
    processed,
    skipped,
    fallback,
    errors,
    finished: done >= total,
  };
}

// ---------- 自动描述：目录同步收尾异步触发，新入索引的图片自动生成描述 ----------
// 与图谱自动构建同一手法：同步只「挂号」，后台循环自行跑完（缓存命中不调模型），
// 同库不重入；未配置模型或已有后台任务时记录跳过原因供 UI 展示。

export interface CaptionBuildStatus {
  running: boolean;
  done: number;
  total: number;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  skipped: string | null;
}

const captionBuildStates = new Map<string, CaptionBuildStatus>();
const runningCaptionBuilds = new Set<string>();

function captionBuildState(kbId: string): CaptionBuildStatus {
  let st = captionBuildStates.get(kbId);
  if (!st) {
    st = { running: false, done: 0, total: 0, startedAt: null, finishedAt: null, error: null, skipped: null };
    captionBuildStates.set(kbId, st);
  }
  return st;
}

/** 后台描述状态（进程级、瞬时）：供图片面板轮询展示进度。 */
export function getCaptionBuildStatus(kbId: string): CaptionBuildStatus {
  return { ...captionBuildState(kbId) };
}

/** 是否存在需要（重新）描述的图片：无描述 / 版本或模型与当前不一致（与批次跳过条件同源）。 */
function hasPendingCaptions(kbId: string): boolean {
  const cfg = getLlmConfig();
  if (!cfg.configured) return false;
  const rows = all<{ caption: string | null; caption_version: string | null; caption_model: string | null }>(
    `SELECT caption, caption_version, caption_model FROM wiki_images WHERE kb_id = ?`,
    [kbId],
  );
  return rows.some(
    (row) =>
      !row.caption ||
      !row.caption.trim() ||
      row.caption_version !== IMAGE_CAPTION_VERSION ||
      (row.caption_model !== cfg.model && row.caption_model !== `fallback:${cfg.model}`),
  );
}

/** 后台跑完全部批次；不 await、不阻塞调用方请求。force=true 时忽略既有描述重新生成。 */
function runCaptionBuildDetached(kbId: string, force = false): void {
  const st = captionBuildState(kbId);
  if (runningCaptionBuilds.has(kbId)) {
    st.skipped = "已有后台描述任务进行中，本次触发跳过";
    return;
  }
  if (!getLlmConfig().configured) {
    st.skipped = "未配置模型，图片描述自动生成未执行";
    return;
  }
  runningCaptionBuilds.add(kbId);
  st.running = true;
  st.done = 0;
  st.total = imageCount(kbId);
  st.startedAt = nowIso();
  st.finishedAt = null;
  st.error = null;
  st.skipped = null;
  void (async () => {
    try {
      let offset = 0;
      for (let guard = 0; guard < 2000; guard++) {
        const r = await captionImagesBatch(kbId, offset, 3, { force });
        st.done = r.done;
        st.total = r.total;
        if (!r.configured || r.finished || r.done <= offset) break;
        offset = r.done;
      }
    } catch (err) {
      st.error = (err as Error).message || "图片描述自动生成失败";
    } finally {
      st.running = false;
      st.finishedAt = nowIso();
      runningCaptionBuilds.delete(kbId);
    }
  })();
}

/** 目录同步收尾挂钩：存在待描述图片时触发后台生成，立即返回不等待。
 *  force=true 无条件挂号且**忽略既有描述重新生成**（「强制重建」用）。 */
export function scheduleAutoCaption(kbId: string, options: { force?: boolean } = {}): { started: boolean; skipped: string | null } {
  if (!options.force && !hasPendingCaptions(kbId)) return { started: false, skipped: null };
  runCaptionBuildDetached(kbId, !!options.force);
  const st = captionBuildState(kbId);
  return { started: st.running, skipped: st.running ? null : st.skipped };
}
