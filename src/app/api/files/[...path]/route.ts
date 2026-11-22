import { NextRequest } from "next/server";
import { readFile, stat } from "node:fs/promises";
import { contentTypeFor, resolveUploadPath } from "@/lib/uploads";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 提供 data/uploads 下的运行时产物（如 MinerU 解析出的文档图片）。路径段经白名单校验，禁止越界访问。 */
export async function GET(_req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) {
  const { path } = await ctx.params;
  const target = resolveUploadPath(path ?? []);
  if (!target) return new Response("Not found", { status: 404 });
  try {
    const info = await stat(target);
    if (!info.isFile()) return new Response("Not found", { status: 404 });
    const body = await readFile(target);
    return new Response(body, {
      headers: {
        "Content-Type": contentTypeFor(target),
        "Content-Length": String(info.size),
        // 解析产物按内容哈希命名，内容不变；允许浏览器长期缓存。
        "Cache-Control": "private, max-age=86400, immutable",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    return new Response("Not found", { status: 404 });
  }
}
