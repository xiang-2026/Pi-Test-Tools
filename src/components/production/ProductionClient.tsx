"use client";

import { useSearchParams } from "next/navigation";
import WelcomeView from "./WelcomeView";
import ConversationView from "./ConversationView";
import type { TaskRow } from "@/lib/queries";

// 用例生成：选中对话时展示工作流视图；其余情况（选中任务 / 未选任何任务）都展示初始对话页。
// 未选任务时初始页不预填任何关联信息，用户可在输入卡左上角自行选择或新建任务；
// 未选择任务时点发送会被校验拦下，因此不存在「需求无处落库」的静默路径。
export default function ProductionClient({ tasks, intro }: { tasks: TaskRow[]; intro: string }) {
  const searchParams = useSearchParams();
  const conversationId = searchParams.get("conversation");
  const taskId = searchParams.get("task");

  if (conversationId) return <ConversationView key={conversationId} conversationId={conversationId} intro={intro} />;

  const task = taskId ? tasks.find((t) => t.id === taskId) ?? null : null;
  return <WelcomeView key={task?.id ?? "unbound"} task={task} />;
}
