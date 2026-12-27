import { notFound } from "next/navigation";
import KnowledgeDetailClient from "@/components/knowledge/KnowledgeDetailClient";
import { getKbOverviewDesc, getKnowledgeBase, knowledgeBaseDetailStats } from "@/lib/queries";
import { ensureKbDescription } from "@/lib/kb-summary";

export const dynamic = "force-dynamic";

/** 深链参数取值：同名参数出现多次时取首个，长度封顶避免异常 URL 撑大页面。 */
function firstParam(value: string | string[] | undefined, limit = 300): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  const text = typeof raw === "string" ? raw.trim() : "";
  return text ? text.slice(0, limit) : undefined;
}

/** 单个知识库详情：概览、内容、页面、图片、图谱。`?page=&anchor=` 直接打开 Wiki 标签的指定页面 / 小节（对话页引用链接）。 */
export default async function KnowledgeBaseDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ page?: string | string[]; anchor?: string | string[] }>;
}) {
  const { id } = await params;
  const query = await searchParams;
  const kb = getKnowledgeBase(id);
  if (!kb) notFound();
  // 存量库自愈：把系统生成的旧描述升级为「业务介绍 + 知识库目录」，用户手写描述不覆盖。
  kb.description = ensureKbDescription(kb);
  return (
    <KnowledgeDetailClient
      kb={kb}
      stats={knowledgeBaseDetailStats(id)}
      descPlaceholder={getKbOverviewDesc()}
      initialPage={firstParam(query.page)}
      initialAnchor={firstParam(query.anchor)}
    />
  );
}
