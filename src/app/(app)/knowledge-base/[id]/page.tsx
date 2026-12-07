import { notFound } from "next/navigation";
import KnowledgeDetailClient from "@/components/knowledge/KnowledgeDetailClient";
import { getKbOverviewDesc, getKnowledgeBase, knowledgeBaseDetailStats } from "@/lib/queries";
import { ensureKbDescription } from "@/lib/kb-summary";

export const dynamic = "force-dynamic";

/** 单个知识库详情：概览、内容、页面、图片、图谱。 */
export default async function KnowledgeBaseDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const kb = getKnowledgeBase(id);
  if (!kb) notFound();
  // 存量库自愈：把系统生成的旧描述升级为「业务介绍 + 知识库目录」，用户手写描述不覆盖。
  kb.description = ensureKbDescription(kb);
  return (
    <KnowledgeDetailClient
      kb={kb}
      stats={knowledgeBaseDetailStats(id)}
      descPlaceholder={getKbOverviewDesc()}
    />
  );
}
