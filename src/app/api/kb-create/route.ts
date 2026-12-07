import { NextRequest } from "next/server";
import { revalidatePath } from "next/cache";
import { createKnowledgeBaseFromFolder } from "@/lib/kb-create";
import type { KbBootstrapProgress } from "@/lib/kb-bootstrap";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface CreateBody {
  path?: unknown;
}

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * 新建知识库（流式进度）：复制目录 → 初始化规则索引 → 拆分同步 → 图片描述 → 图谱。
 * 使用 SSE 而不是 Server Action，避免长流程期间前端只能显示「复制中」。
 */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as CreateBody;
  const path = typeof body.path === "string" ? body.path.trim() : "";
  if (!path) {
    return new Response(JSON.stringify({ error: "缺少文件夹路径" }), {
      status: 400,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      let clientGone = false;
      req.signal.addEventListener("abort", () => {
        clientGone = true;
      });
      const send = (event: string, data: unknown) => {
        if (clientGone) return;
        try {
          controller.enqueue(encoder.encode(sse(event, data)));
        } catch {
          clientGone = true;
        }
      };
      const onProgress = (event: KbBootstrapProgress) => send("progress", event);

      try {
        send("start", { path });
        const created = await createKnowledgeBaseFromFolder(path, { onProgress });
        revalidatePath("/knowledge-base");
        revalidatePath(`/knowledge-base/${created.id}`);
        send("done", created);
      } catch (err) {
        send("error", { message: (err as Error).message || "新建知识库失败" });
      } finally {
        try {
          controller.close();
        } catch {
          /* 客户端已断开时 close 会抛错，忽略 */
        }
      }
    },
  });

  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform" },
  });
}
