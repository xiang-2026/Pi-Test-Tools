import { NextRequest } from "next/server";
import { addChatMessage, getConversation } from "@/lib/queries";
import { executeStage, recordUserMessage } from "@/lib/stage-runner";
import type { WorkflowStage } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 失败分类 → 重试提示的用户可读原因短语。 */
function retryReasonLabel(kind?: string): string | undefined {
  switch (kind) {
    case "rate_limited":
      return "限流";
    case "server":
      return "服务错误";
    case "network":
      return "网络中断";
    case "timeout":
      return "响应超时";
    case "empty":
      return "空响应";
    case "auth":
      return "鉴权失败";
    case "bad_request":
      return "请求被拒";
    case "context_overflow":
      return "上下文超限";
    default:
      return undefined;
  }
}

interface ChatBody {
  conversationId: string;
  message: string;
  stage?: WorkflowStage;
}

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * 阶段执行（流式）：优先透传模型增量（delta 事件）；本地引擎无真流式时，
 * 由本路由把完整产出分片模拟推送，保证前端呈现一致的流式体验。
 * 执行前先以 thinking 事件下发「深度思考」思路大纲，供阶段卡片上方展示。
 */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as ChatBody;
  const { conversationId, message } = body;
  const stage: WorkflowStage = body.stage ?? "prd-analysis";

  const conversation = getConversation(conversationId);
  if (!conversation) {
    return new Response(JSON.stringify({ error: "对话不存在" }), { status: 404 });
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      // 客户端断开（停止生成/离开页面）：停止推送即可；服务端的执行与落库继续完成。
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
      try {
        send("start", { stage });
        recordUserMessage(conversationId, message ?? "", stage);
        const result = await executeStage(
          conversationId,
          stage,
          message,
          (text) => send("delta", { text }),
          (text) => send("thinking", { text }),
          (attempt, maxAttempts, kind, info) =>
            send("retry", { attempt, maxAttempts, reason: retryReasonLabel(kind), ...info }),
          () => send("calling", { stage }),
          // 对齐 ZCode TailDiscarded：已输出的半截内容作废，前端清空后由重试整段重新推送。
          (info) =>
            send("reset", {
              ...info,
              message: "连接中断，已丢弃未完成的输出，正在重新连接",
            }),
        );
        // 未产生真流式增量（本地引擎 / 降级通道）：分片模拟推送完整产出。
        if (!result.streamed && result.content) {
          const chunks = result.content.match(/[\s\S]{1,24}/g) ?? [];
          for (const chunk of chunks) {
            send("delta", { text: chunk });
            await new Promise((r) => setTimeout(r, 12));
          }
        }
        addChatMessage(conversationId, "assistant", result.content, stage);
        send("done", { stage, skillName: result.skillName, usedLlm: result.usedLlm, via: result.via });
      } catch (err) {
        send("error", { message: (err as Error).message });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
