// wiki 图片索引：记录页面引用/独立图片的 URL、alt 与 caption，供图片描述批量生成与检索使用。
// 图片描述分块使用 captionChunkRef(页面路径, url)，图片内容变化会生成新 URL，旧分块由同步清理。

import { createHash } from "node:crypto";
import { all, get, newId, nowIso, run } from "./db";

export const IMAGE_CAPTION_VERSION = "v1";

export interface WikiImageRow {
  id: string;
  kb_id: string;
  project_id: string | null;
  source_ref: string;
  url: string;
  original_src: string | null;
  alt: string | null;
  caption: string | null;
  caption_model: string | null;
  caption_version: string | null;
}

export interface ImageStats {
  images: number;
  captioned: number;
}

/** 描述分块 ref：页面路径 + URL 哈希，既按页面可定位，也能区分同页多图。 */
export function captionChunkRef(sourceRef: string, url: string): string {
  const hash = createHash("sha256").update(url).digest("hex").slice(0, 16);
  return `${sourceRef}#image:${hash}`;
}

export function upsertWikiImage(input: {
  kbId: string;
  projectId: string | null;
  sourceRef: string;
  url: string;
  originalSrc?: string | null;
  alt?: string | null;
}): void {
  run(
    `INSERT INTO wiki_images (id, kb_id, project_id, source_ref, url, original_src, alt, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(kb_id, url) DO UPDATE SET
       project_id = excluded.project_id,
       source_ref = excluded.source_ref,
       original_src = excluded.original_src,
       alt = excluded.alt,
       updated_at = excluded.updated_at`,
    [
      newId("wimg"),
      input.kbId,
      input.projectId,
      input.sourceRef,
      input.url,
      input.originalSrc ?? null,
      input.alt ?? null,
      nowIso(),
    ],
  );
}

export function listImages(kbId: string, offset = 0, limit = 10): WikiImageRow[] {
  return all<WikiImageRow>(
    `SELECT id, kb_id, project_id, source_ref, url, original_src, alt, caption, caption_model, caption_version
     FROM wiki_images WHERE kb_id = ?
     ORDER BY source_ref ASC, url ASC
     LIMIT ? OFFSET ?`,
    [kbId, limit, offset],
  );
}

export function imageCount(kbId: string): number {
  return get<{ c: number }>(`SELECT COUNT(*) AS c FROM wiki_images WHERE kb_id = ?`, [kbId])?.c ?? 0;
}

export function imageCaptionStats(kbId: string): ImageStats {
  return {
    images: imageCount(kbId),
    captioned:
      get<{ c: number }>(
        `SELECT COUNT(*) AS c FROM wiki_images WHERE kb_id = ? AND caption IS NOT NULL AND TRIM(caption) <> ''`,
        [kbId],
      )?.c ?? 0,
  };
}

export function setImageCaption(kbId: string, url: string, caption: string, model: string): void {
  run(
    `UPDATE wiki_images SET caption = ?, caption_model = ?, caption_version = ?, updated_at = ? WHERE kb_id = ? AND url = ?`,
    [caption, model, IMAGE_CAPTION_VERSION, nowIso(), kbId, url],
  );
}

export function deleteWikiImage(kbId: string, url: string): void {
  run(`DELETE FROM wiki_images WHERE kb_id = ? AND url = ?`, [kbId, url]);
}

export function listImageUrls(kbId: string): Array<{ url: string; source_ref: string }> {
  return all<{ url: string; source_ref: string }>(`SELECT url, source_ref FROM wiki_images WHERE kb_id = ?`, [kbId]);
}
