import TestCasesClient from "@/components/testcases/TestCasesClient";
import { listAllProjects, listTestCases } from "@/lib/queries";

export const dynamic = "force-dynamic";

// 支持 ?project=<id> 深链：从生产页「查看用例」跳转时直接筛出该项目的用例。
export default async function TestCasesPage({ searchParams }: { searchParams: Promise<{ project?: string }> }) {
  const { project } = await searchParams;
  const initialProjectId = project ?? "";
  const initial = listTestCases({ page: 1, pageSize: 5, projectId: initialProjectId || undefined });
  const projects = listAllProjects();
  return <TestCasesClient initial={initial} projects={projects} initialProjectId={initialProjectId} />;
}
