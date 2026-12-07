// 浏览器端 SSE 流读取工具，用于对话生产的流式输出 (PRD §5.6)。
export interface SseHandlers {
  onStart?: (data: unknown) => void;
  onDelta?: (text: string) => void;
  onThinking?: (text: string) => void;
  /** 模型调用发起的心跳信号（区分「调用中」与「挂死」）。 */
  onCalling?: (data: unknown) => void;
  /** 知识库 Agent 的工具执行活动。 */
  onTool?: (data: SseToolEvent) => void;
  /** 知识库写入提案（待用户确认）。 */
  onProposal?: (data: SseProposal) => void;
  /** 完全访问模式下本轮已直接写入并同步的文件。 */
  onApplied?: (data: SseApplied) => void;
  /** 长流程的阶段性进度（知识库初始化等）。 */
  onProgress?: (data: SseProgress) => void;
  onDone?: (data: unknown) => void;
  onError?: (message: string) => void;
}

export interface SseApplied {
  applied: Array<{ id: string; path: string; mode: string; bytes: number }>;
  /** 写入记录（同时已持久化为会话消息）。 */
  record: string;
  synced: boolean;
  error?: string | null;
}

export interface SseProgress {
  phase: string;
  label: string;
  done?: number;
  total?: number;
  detail?: string;
}

export interface SseToolEvent {
  phase: "start" | "end";
  name: string;
  isError?: boolean;
  durationMs?: number;
}

export interface SseProposal {
  id: string;
  path: string;
  mode: "create" | "update" | "append";
  reason?: string | null;
  content: string;
  truncated?: boolean;
  baseContent?: string | null;
}

export async function streamSse(url: string, body: unknown, handlers: SseHandlers, signal?: AbortSignal): Promise<void> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    handlers.onError?.(detail || `请求失败 (${res.status})`);
    return;
  }
  if (!res.body) {
    handlers.onError?.("服务未返回数据流");
    return;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const events = buffer.split("\n\n");
    buffer = events.pop() ?? "";
    for (const evt of events) {
      const lines = evt.split("\n");
      const eventLine = lines.find((l) => l.startsWith("event:"));
      const dataLine = lines.find((l) => l.startsWith("data:"));
      if (!dataLine) continue;
      const event = eventLine ? eventLine.slice(6).trim() : "message";
      let payload: unknown = {};
      try {
        payload = JSON.parse(dataLine.slice(5).trim());
      } catch {
        payload = {};
      }
      if (event === "start") handlers.onStart?.(payload);
      else if (event === "delta") handlers.onDelta?.((payload as { text?: string }).text ?? "");
      else if (event === "thinking") handlers.onThinking?.((payload as { text?: string }).text ?? "");
      else if (event === "calling") handlers.onCalling?.(payload);
      else if (event === "tool") handlers.onTool?.(payload as SseToolEvent);
      else if (event === "proposal") handlers.onProposal?.(payload as SseProposal);
      else if (event === "applied") handlers.onApplied?.(payload as SseApplied);
      else if (event === "progress") handlers.onProgress?.(payload as SseProgress);
      else if (event === "done") handlers.onDone?.(payload);
      else if (event === "error") handlers.onError?.((payload as { message?: string }).message ?? "未知错误");
    }
  }
}
