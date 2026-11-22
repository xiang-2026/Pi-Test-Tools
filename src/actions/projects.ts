"use server";

import { revalidatePath } from "next/cache";
import { getDb, newId, nowIso } from "@/lib/db";
import {
  addActivity,
  createProject,
  deleteProject,
  getProject,
  listAllProjects,
  listProjects,
  projectDocContent,
  updateProject,
  type ProjectFilter,
  type ProjectInput,
} from "@/lib/queries";

export async function fetchProjectsAction(filter: ProjectFilter) {
  return listProjects(filter);
}

export async function fetchAllProjectsAction() {
  return listAllProjects();
}

export async function getProjectAction(id: string) {
  return getProject(id);
}

export async function createProjectAction(input: ProjectInput) {
  if (!input.name?.trim()) throw new Error("项目名称为必填项");
  const id = createProject(input);
  revalidatePath("/projects");
  revalidatePath("/");
  return id;
}

export async function updateProjectAction(id: string, input: ProjectInput) {
  if (!input.name?.trim()) throw new Error("项目名称为必填项");
  updateProject(id, input);
  revalidatePath("/projects");
}

export async function deleteProjectAction(id: string) {
  deleteProject(id);
  revalidatePath("/projects");
  revalidatePath("/");
}

export async function getProjectDocAction(projectId: string) {
  return projectDocContent(projectId);
}

export async function saveProjectDocAction(projectId: string, content: string) {
  const db = getDb();
  const existing = db
    .prepare("SELECT id FROM requirements_docs WHERE project_id = ? ORDER BY version DESC LIMIT 1")
    .get(projectId) as { id: string } | undefined;
  if (existing) {
    db.prepare("UPDATE requirements_docs SET parsed_markdown = ?, raw_content = ? WHERE id = ?").run(content, content, existing.id);
  } else {
    db.prepare(
      "INSERT INTO requirements_docs (id, project_id, version, file_name, file_type, raw_content, parsed_markdown, status) VALUES (?, ?, 1, ?, 'md', ?, ?, 'parsed')",
    ).run(newId("doc"), projectId, "requirement.md", content, content);
  }
  addActivity(projectId, "编辑需求文档", "在线编辑项目 PRD 内容");
  revalidatePath("/projects");
  revalidatePath("/production");
  return nowIso();
}
