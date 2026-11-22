import { notFound } from "next/navigation";
import KnowledgeDetailClient from "@/components/knowledge/KnowledgeDetailClient";
import { getKbOverviewDesc, getKnowledgeBase, knowledgeBaseDetailStats, listAllProjects } from "@/lib/queries";
import { resolveWikiDir, wikiDirCandidates } from "@/lib/knowledge-sync";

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
  // 本地 wiki 显示实际落盘目录：存在时返回真实路径；未创建时按同规则给出预期路径。
  const localDir = kb.category === "local-wiki" ? resolveWikiDir(kb.path ?? "") : null;
  const localDirExpected =
    kb.category === "local-wiki" ? (wikiDirCandidates(kb.path ?? "")[0] ?? "") : "";
  return (
    <KnowledgeDetailClient
      kb={kb}
      projects={listAllProjects()}
      stats={knowledgeBaseDetailStats(id)}
      localDir={localDir}
      localDirExpected={localDirExpected || null}
      descPlaceholder={getKbOverviewDesc()}
    />
  );
}
