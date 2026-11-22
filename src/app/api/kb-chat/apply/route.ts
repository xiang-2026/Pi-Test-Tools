import { NextRequest } from "next/server";
import { revalidatePath } from "next/cache";
import { applyPendingKbProposals } from "@/lib/kb/proposals";
import { appendKbChatMessage } from "@/lib/kb/chat-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MODE_LABELS: Record<string, string> = { create: "新建", update: "更新", append: "追加" };

/** 用户确认后应用某会话下的全部待确认写入提案，并同步回知识库展示数据。 */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as { conversationId?: string };
  const conversationId = typeof body.conversationId === "string" ? body.conversationId.trim() : "";
  if (!conversationId) {
    return Response.json({ error: "缺少 conversationId" }, { status: 400 });
  }
  try {
    const result = await applyPendingKbProposals(conversationId);
    revalidatePath("/knowledge-base");
    if (result.kbId) revalidatePath(`/knowledge-base/${result.kbId}`);
    if (result.conflicts.length) {
      return Response.json(
        { error: "有提案因文件变化或路径问题无法应用，请重新生成", ...result },
        { status: 409 },
      );
    }
    if (!result.sync) {
      return Response.json(
        { error: "文件已写入，但知识库同步失败，请稍后重试同步", ...result },
        { status: 502 },
      );
    }
    // 写入确认记录持久化进会话：用户在对话里（含刷新/恢复后）能看到落盘结果。
    const record = [
      `已应用 ${result.applied.length} 个写入提案并同步知识库：`,
      ...result.applied.map((item) => `- ${MODE_LABELS[item.mode] ?? item.mode} ${item.path}`),
    ].join("\n");
    appendKbChatMessage(result.kbId, conversationId, "assistant", record);
    return Response.json({ ok: true, record, ...result });
  } catch (err) {
    return Response.json({ error: (err as Error).message || "写入失败" }, { status: 400 });
  }
}
