// 生成中的阶段注册表（进程内内存态）：记录哪个对话的哪个阶段正在生成。
// 用于页面刷新后恢复「生成中」显示、以及防止同一阶段被并发重复执行。进程重启即清空。

const globalForRuns = globalThis as unknown as { __tcs_running_stages?: Set<string> };

function registry(): Set<string> {
  globalForRuns.__tcs_running_stages ??= new Set<string>();
  return globalForRuns.__tcs_running_stages;
}

function key(conversationId: string, stage: string): string {
  return `${conversationId}:${stage}`;
}

export function isStageRunning(conversationId: string, stage: string): boolean {
  return registry().has(key(conversationId, stage));
}

export function markStageRunning(conversationId: string, stage: string): void {
  registry().add(key(conversationId, stage));
}

export function unmarkStageRunning(conversationId: string, stage: string): void {
  registry().delete(key(conversationId, stage));
}

/** 某个对话当前正在生成的阶段列表（如 ["prd-clarify"]）。 */
export function getRunningStages(conversationId: string): string[] {
  const prefix = `${conversationId}:`;
  return [...registry()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
}
