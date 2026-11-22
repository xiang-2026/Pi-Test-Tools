"use server";

import { revalidatePath } from "next/cache";
import { deleteActivityLog, listActivityLogs, projectStats } from "@/lib/queries";

export async function fetchDashboardAction() {
  return { stats: projectStats(), logs: listActivityLogs(1, 100) };
}

export async function deleteActivityLogAction(id: string) {
  deleteActivityLog(id);
  revalidatePath("/");
}
