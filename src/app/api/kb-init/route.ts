import { NextRequest } from "next/server";
import { revalidatePath } from "next/cache";
import { extractJson } from "@/lib/agent/provider";
import { runPiSkillWithModel } from "@/lib/agent/pi-provider";
import {
  createKnowledgeBase,
  getProject,
  listAllProjects,
  listKnowledgeBases,
  projectDocContent,
} from "@/lib/queries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface InitBody {
  message?: string;
  projectId?: string | null;
}

interface InitPlan {
  name?: string;
  description?: string;
  category?: "local-wiki" | "online";
  path?: string;
  project_id?: string;
  tags?: string[];
  summary?: string;
  next_steps?: string[];
}

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function asText(value: unknown, limit: number): string {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}

function asStringArray(value: unknown, limit: number, itemLimit: number): string[] {
  return Array.isArray(value)
    ? value
        .filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
        .map((item) => item.trim().slice(0, itemLimit))
        .slice(0, limit)
    : [];
}

function fallbackPlan(message: string, projectName?: string): InitPlan {
  const first = message.split(/[。\n，,]/)[0]?.trim() ?? "";
  return {
    name: (projectName ? `${projectName}知识库` : first.slice(0, 24) || "新建知识库").slice(0, 30),
    description: message.slice(0, 200),
    category: "local-wiki",
    path: projectName ? `${projectName}/` : "",
    tags: [],
    summary: "Pi 初始化不可用，已按本地规则创建，可在详情页继续完善。",
    next_steps: ["同步目录或导入内容", "生成图片描述", "构建知识图谱"],
  };
}

function sanitizePlan(raw: unknown, message: string, projectName?: string): InitPlan {
  const root = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const fallback = fallbackPlan(message, projectName);
  return {
    name: asText(root.name, 30) || fallback.name,
    description: asText(root.description, 300) || fallback.description,
    category: root.category === "online" ? "online" : "local-wiki",
    path: asText(root.path, 300),
    project_id: asText(root.project_id, 80),
    tags: asStringArray(root.tags, 8, 20),
    summary: asText(root.summary, 200) || fallback.summary,
    next_steps: asStringArray(root.next_steps, 3, 60).length ? asStringArray(root.next_steps, 3, 60) : fallback.next_steps,
  };
}

function uniqueName(candidate: string, existing: Set<string>): string {
  const base = candidate.trim() || "新建知识库";
  if (!existing.has(base)) return base;
  let index = 2;
  while (existing.has(`${base} (${index})`)) index += 1;
  return `${base} (${index})`;
}

/**
 * 知识库初始化：用 Pi 原生 Skill `kb-init` 生成知识库配置，然后创建知识库记录。
 * 失败或未配置模型时回退本地规则，保证创建流程不中断。
 */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as InitBody;
  const message = (typeof body.message === "string" ? body.message.trim() : "").slice(0, 4000);
  if (!message) {
    return new Response(JSON.stringify({ error: "请先描述要创建的知识库" }), {
      status: 400,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }

  const requestedProjectId =
    typeof body.projectId === "string" && body.projectId.trim() ? body.projectId.trim() : null;
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      // 客户端断开（停止生成/离开页面）：停止推送即可；服务端的执行与落库继续完成。
      let clientGone = false;
      req.signal.addEventListener("abort", () => {
        clientGone = true;
      });
      const send = (event: string, data: unknown) => {
        if (clientGone) return;
        try {
          controller.enqueue(encoder.encode(sse(event, data)));
        } catch {
          clientGone = true;
        }
      };
      try {
        send("start", {});
        const projects = listAllProjects();
        const projectIds = new Set(projects.map((project) => project.id));
        const existing = listKnowledgeBases({ page: 1, pageSize: 100 }).items;
        const project = requestedProjectId && projectIds.has(requestedProjectId) ? getProject(requestedProjectId) : undefined;
        const doc = project ? projectDocContent(project.id).slice(0, 1500) : "";
        const context = [
          `用户请求：${message}`,
          `关联项目：${project ? `${project.name}（${project.id}）\n项目描述：${project.description ?? "无"}` : "未指定"}`,
          project && doc ? `项目 PRD 摘要：\n${doc}` : "",
          `可用项目：${projects.map((item) => `${item.id} ${item.name}`).join("；") || "无"}`,
          `现有知识库：${existing.map((item) => `${item.name}（${item.category}，${item.path}）`).join("；") || "无"}`,
          "请严格按照 kb-init 技能输出 JSON。",
        ]
          .filter(Boolean)
          .join("\n\n");

        let plan: InitPlan;
        let via = "pi";
        let notice: string | undefined;
        try {
          const result = await runPiSkillWithModel(
            "kb-init",
            context,
            (delta) => {
              if (delta) send("delta", { text: delta });
            },
            (delta) => {
              if (delta) send("thinking", { text: delta });
            },
          );
          plan = sanitizePlan(extractJson<unknown>(result.text), message, project?.name);
        } catch (err) {
          via = "fallback";
          notice = `Pi 初始化不可用：${(err as Error).message.slice(0, 200)}；已按本地规则创建。`;
          send("delta", { text: `\n${notice}\n` });
          plan = fallbackPlan(message, project?.name);
        }

        const planProjectId = plan.project_id && projectIds.has(plan.project_id) ? plan.project_id : null;
        const projectId = (requestedProjectId && projectIds.has(requestedProjectId) ? requestedProjectId : null) ?? planProjectId;
        const projectName = projectId ? projects.find((item) => item.id === projectId)?.name : project?.name;
        const category = plan.category === "online" ? "online" : "local-wiki";
        const name = uniqueName(plan.name || fallbackPlan(message, projectName).name || "新建知识库", new Set(existing.map((item) => item.name)));
        const kbId = createKnowledgeBase({
          project_id: projectId,
          name,
          description: plan.description ?? "",
          category,
          path: plan.path ?? "",
        });
        revalidatePath("/knowledge-base");

        send("done", {
          kbId,
          name,
          category,
          path: plan.path ?? "",
          via,
          notice,
          summary: plan.summary,
          next_steps: plan.next_steps,
        });
      } catch (err) {
        send("error", { message: (err as Error).message || "知识库初始化失败" });
      } finally {
        try {
          controller.close();
        } catch {
          /* 客户端已断开时 close 会抛错，忽略 */
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
