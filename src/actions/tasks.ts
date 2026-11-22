"use server";

import { revalidatePath } from "next/cache";
import {
  createConversation,
  createTask,
  deleteConversation,
  deleteTask,
  getConversation,
  listTasks,
  renameConversation,
  setTaskPinned,
  updateTask,
} from "@/lib/queries";

export async function fetchTasksAction() {
  return listTasks();
}

export async function createTaskAction(projectId: string | null, name?: string) {
  const id = createTask(projectId, name);
  revalidatePath("/production");
  return id;
}

/** 编辑任务配置（名称 / 关联项目），确认后同步生效。 */
export async function updateTaskAction(id: string, name: string, projectId: string | null) {
  if (!name.trim()) throw new Error("请输入任务名称");
  updateTask(id, { name: name.trim(), projectId });
  revalidatePath("/production");
  return id;
}

/** 置顶 / 取消置顶任务（右键菜单）。 */
export async function setTaskPinnedAction(id: string, pinned: boolean) {
  setTaskPinned(id, pinned);
  revalidatePath("/production");
  return id;
}

export async function deleteTaskAction(id: string) {
  deleteTask(id);
  revalidatePath("/production");
  revalidatePath("/");
}

export async function createConversationAction(taskId: string, title?: string) {
  const id = createConversation(taskId, title);
  revalidatePath("/production");
  return id;
}

/** 重命名对话（右键菜单）。 */
export async function renameConversationAction(id: string, title: string) {
  if (!title.trim()) throw new Error("请输入对话名称");
  renameConversation(id, title.trim());
  revalidatePath("/production");
  return id;
}

export async function deleteConversationAction(id: string) {
  deleteConversation(id);
  revalidatePath("/production");
}

export async function getConversationAction(id: string) {
  return getConversation(id);
}
