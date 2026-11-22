// 运行时上传产物目录（解析出的文档图片等）。默认 ./data/uploads，与 SQLite 同在 data/ 下且已被 .gitignore 忽略。
// 不放在 public/：Next.js 仅在构建期收集 public/ 资源，运行期新增的文件不会被静态服务，因此经 /api/files 路由读取。

import { existsSync, mkdirSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export const UPLOADS_URL_PREFIX = "/api/files";

export function uploadsRoot(): string {
  const configured = process.env.APP_UPLOADS_DIR?.trim();
  return configured ? resolve(configured) : join(process.cwd(), "data", "uploads");
}

export function ensureUploadsDir(...segments: string[]): string {
  const dir = join(uploadsRoot(), ...segments);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

/** 把 URL 路径段解析为 uploads 内的绝对路径；越界（..、绝对路径、空段）时返回 null。 */
export function resolveUploadPath(segments: string[]): string | null {
  if (!segments.length) return null;
  for (const s of segments) {
    if (!s || s === "." || s === ".." || s.includes("\\") || s.includes("/") || isAbsolute(s)) return null;
  }
  const root = uploadsRoot();
  const target = resolve(root, ...segments);
  const rel = relative(root, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.split(sep).includes("..")) return null;
  return target;
}

/** 由 uploads 内相对路径生成可访问 URL。 */
export function uploadUrl(...segments: string[]): string {
  return `${UPLOADS_URL_PREFIX}/${segments.map(encodeURIComponent).join("/")}`;
}

const CONTENT_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  jp2: "image/jp2",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  tif: "image/tiff",
  tiff: "image/tiff",
  md: "text/markdown; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  json: "application/json; charset=utf-8",
  pdf: "application/pdf",
};

export function contentTypeFor(fileName: string): string {
  const i = fileName.lastIndexOf(".");
  const ext = i >= 0 ? fileName.slice(i + 1).toLowerCase() : "";
  return CONTENT_TYPES[ext] ?? "application/octet-stream";
}
