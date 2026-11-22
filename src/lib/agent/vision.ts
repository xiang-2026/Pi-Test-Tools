// 检索阶段的多模态增强：把知识库检索命中的图片交给视觉模型，
// 结合界面图 / 流程图补充需求细节（字段、入口、状态流转）。
// - 站内图片（/api/files/...）读取本地文件转 base64 data URL；
// - 外链图片保持原 URL（由模型服务端拉取）；
// - 加载失败的图片跳过；全部失败或无图时返回空数组，调用方回退纯文本。

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { RetrievedKnowledge } from "../types";
import { uploadsRoot, UPLOADS_URL_PREFIX } from "../uploads";
import { kbVisionImageLimit } from "../kb/settings";

/** 单张图片大小上限（字节）：超过则跳过，避免 base64 撑爆请求体。 */
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

/** 从检索结果收集图片：按相关度排序去重（image_caption 命中优先带 alt 依据）。上限每次调用时从设置读取，改设置立即生效。 */
export function collectKnowledgeImages(knowledge: RetrievedKnowledge[], limit = kbVisionImageLimit()): Array<{ url: string; alt?: string }> {
  const seen = new Set<string>();
  const out: Array<{ url: string; alt?: string; relevance: number }> = [];
  for (const item of knowledge) {
    for (const image of item.images ?? (item.image_url ? [{ url: item.image_url, alt: undefined as string | undefined }] : [])) {
      if (!image?.url || seen.has(image.url)) continue;
      seen.add(image.url);
      out.push({ url: image.url, alt: image.alt ?? (item.images?.[0]?.alt as string | undefined), relevance: item.relevance });
    }
  }
  return out
    .sort((a, b) => b.relevance - a.relevance)
    .slice(0, limit)
    .map(({ url, alt }) => ({ url, alt }));
}

/** 站内文件 URL → 本地绝对路径（/api/files/<kind>/<id>/<file> → data/uploads/<kind>/<id>/<file>）。 */
function localPathFor(url: string): string | null {
  if (!url.startsWith(UPLOADS_URL_PREFIX + "/")) return null;
  const rel = url.slice(UPLOADS_URL_PREFIX.length + 1).split("/").filter((s) => s && s !== "." && !s.startsWith("."));
  if (!rel.length) return null;
  return join(uploadsRoot(), ...rel);
}

/** 站内图片转 base64 data URL；外链原样返回；不可用返回 null。 */
export async function toModelImageUrl(url: string): Promise<string | null> {
  if (/^https?:\/\//i.test(url)) return url;
  if (url.startsWith("data:image/")) return url;
  const file = localPathFor(url);
  if (!file) return null;
  try {
    const info = statSync(file);
    if (!info.isFile() || info.size > MAX_IMAGE_BYTES || info.size === 0) return null;
    const ext = file.slice(file.lastIndexOf(".")).toLowerCase();
    const mime = MIME_BY_EXT[ext];
    if (!mime) return null;
    return `data:${mime};base64,${readFileSync(file).toString("base64")}`;
  } catch {
    return null;
  }
}
