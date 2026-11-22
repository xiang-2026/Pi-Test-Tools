import KnowledgeChatPage from "@/components/knowledge/KnowledgeChatPage";
import { getKnowledgeBase } from "@/lib/queries";
import { ALL_KNOWLEDGE_BASE } from "@/lib/knowledge-all";

export const dynamic = "force-dynamic";

// 知识库对话页：kb=all 为跨全部知识库的对话（知识库首页跳转过来），kb=<id> 为单库对话调试。
// q 为首页带入的初始问题，挂载后自动发送一次并从 URL 清除。
// conv 为首页历史入口带入的会话 ID，挂载后自动恢复该会话并从 URL 清除。
export default async function KnowledgeChatRoute({
  searchParams,
}: {
  searchParams: Promise<{ kb?: string | string[]; q?: string | string[]; conv?: string | string[] }>;
}) {
  const params = await searchParams;
  const kbId = typeof params.kb === "string" ? params.kb : undefined;
  const kb = kbId === "all" ? ALL_KNOWLEDGE_BASE : kbId ? getKnowledgeBase(kbId) : null;
  const question = typeof params.q === "string" ? params.q.slice(0, 2000) : undefined;
  const conversationId = typeof params.conv === "string" ? params.conv : undefined;
  return <KnowledgeChatPage kb={kb} initialQuestion={question} initialConversationId={conversationId} />;
}
