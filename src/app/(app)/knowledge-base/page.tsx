import KnowledgeHome from "@/components/knowledge/KnowledgeHome";
import { listAllProjects } from "@/lib/queries";

export const dynamic = "force-dynamic";

/** 知识库三栏工作台：目录结构树 + 文件内容展示 + Pi 原生对话框。 */
export default function KnowledgeBasePage() {
  return <KnowledgeHome projects={listAllProjects()} />;
}
