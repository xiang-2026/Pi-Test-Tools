import { NextRequest } from "next/server";
import { revalidatePath } from "next/cache";
import { rejectPendingKbProposals } from "@/lib/kb/proposals";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 拒绝某会话下的全部待确认写入提案（不写入任何文件）。 */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as { conversationId?: string };
  const conversationId = typeof body.conversationId === "string" ? body.conversationId.trim() : "";
  if (!conversationId) {
    return Response.json({ error: "缺少 conversationId" }, { status: 400 });
  }
  const rejected = rejectPendingKbProposals(conversationId);
  revalidatePath("/knowledge-base");
  return Response.json({ ok: true, rejected });
}
