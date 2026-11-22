import ProjectsClient from "@/components/projects/ProjectsClient";
import { listProjects } from "@/lib/queries";

export const dynamic = "force-dynamic";

export default function ProjectsPage() {
  const initial = listProjects({ page: 1, pageSize: 5 });
  return <ProjectsClient initial={initial} />;
}
