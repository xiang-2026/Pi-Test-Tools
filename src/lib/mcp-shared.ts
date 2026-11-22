// MCP 配置的纯逻辑：类型、暴露模式、校验与模板。
// 该模块必须保持「零 Node 依赖」——客户端组件（系统设置）会直接引用它，
// 一旦引入 @earendil-works/pi-coding-agent 或 node:fs，就会把 Pi SDK 的 wasm/fs 打进浏览器包。

/** Pi 支持的四种工具暴露方式。 */
export const MCP_EXPOSURES = ["codemode", "deferred", "direct", "hidden"] as const;
export type McpExposureName = (typeof MCP_EXPOSURES)[number];

export interface McpServerView {
  name: string;
  transport: "stdio" | "http";
  /** stdio 为可执行命令，http 为 URL。 */
  target: string;
  args: string[];
  enabled: boolean;
  exposure: string;
  scope: "global" | "project";
  /** 该条目来自哪个文件。 */
  source: string;
  /** 环境变量键名列表（值不回传，避免密钥泄漏到界面）。 */
  envKeys?: string[];
}

export interface McpConfigSnapshot {
  globalPath: string;
  projectPath: string;
  /** 项目级配置是否存在（只在受信任项目生效，此处仅展示）。 */
  projectExists: boolean;
  globalRaw: string;
  projectRaw: string;
  servers: McpServerView[];
  /** 解析失败时的原因（文件存在但内容非法）。 */
  error?: string;
}

interface RawServer {
  command?: unknown;
  url?: unknown;
  type?: unknown;
  args?: unknown;
  enabled?: unknown;
  exposure?: unknown;
}

export interface McpValidation {
  ok: boolean;
  error?: string;
}

/** 校验配置文本：必须是 JSON 对象，`mcpServers` 内每项要么是 stdio（command）要么是 http（url）。 */
export function validateMcpConfigText(raw: string): McpValidation {
  const text = raw.trim();
  if (!text) return { ok: true };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { ok: false, error: `JSON 格式错误：${(err as Error).message}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: '顶层必须是 JSON 对象，形如 {"mcpServers": { ... }}' };
  }
  const record = parsed as Record<string, unknown>;
  const servers = record.mcpServers;
  if (servers !== undefined && (typeof servers !== "object" || servers === null || Array.isArray(servers))) {
    return { ok: false, error: "mcpServers 必须是对象（服务器名 → 配置）" };
  }
  if (servers) {
    for (const [name, value] of Object.entries(servers as Record<string, unknown>)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        return { ok: false, error: `服务器「${name}」的配置必须是对象` };
      }
      const cfg = value as RawServer;
      const type = typeof cfg.type === "string" ? cfg.type : undefined;
      const hasCommand = typeof cfg.command === "string" && cfg.command.length > 0;
      const hasUrl = typeof cfg.url === "string" && cfg.url.length > 0;
      // 只覆盖 enabled/exposure 的局部条目是合法的（Pi 用它来在单个项目里关闭服务器）
      const overrideOnly = !hasCommand && !hasUrl && type === undefined;
      if (!overrideOnly && !hasCommand && !hasUrl) {
        return { ok: false, error: `服务器「${name}」缺少 command（stdio）或 url（http）` };
      }
      if (type !== undefined && type !== "stdio") {
        return { ok: false, error: `服务器「${name}」的 type 只支持 "stdio"（HTTP 服务器用 url 字段）` };
      }
      if (cfg.exposure !== undefined) {
        const exposure = String(cfg.exposure);
        if (!MCP_EXPOSURES.includes(exposure as McpExposureName) && exposure !== "codemode-deferred") {
          return {
            ok: false,
            error: `服务器「${name}」的 exposure 无效：${exposure}（可选 ${MCP_EXPOSURES.join(" / ")}）`,
          };
        }
      }
      if (cfg.args !== undefined && !Array.isArray(cfg.args)) {
        return { ok: false, error: `服务器「${name}」的 args 必须是数组` };
      }
    }
  }
  return { ok: true };
}

/** 供设置页展示的默认配置模板。 */
export const MCP_CONFIG_TEMPLATE = `{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."],
      "exposure": "direct"
    }
  }
}`;

/** 表单提交 / 开关切换时的单个服务器条目（enabled=true 时序列化会省略 enabled 键，与 Pi 语义一致）。 */
export interface McpServerEntryInput {
  /** 更新前的名称；新增传 null。与 name 不同表示重命名。 */
  originalName: string | null;
  name: string;
  transport: "stdio" | "http";
  command: string;
  url: string;
  args: string[];
  exposure: string;
  enabled: boolean;
  /** 环境变量；省略（undefined）时保留原条目的 env（如开关切换），传对象则整体替换。 */
  env?: Record<string, string> | null;
}

/**
 * 在配置文本上新增 / 更新 / 重命名 / 删除单个服务器，返回重排后的完整文本。
 * entry=null 表示删除 originalName 对应的服务器。约定：enabled=true 时不写 enabled 键。
 * 纯 JSON 操作（零 Node 依赖），客户端可直接调用；调用方拿到 text 后自行保存。
 */
export function updateMcpServerEntry(
  raw: string,
  entry: McpServerEntryInput | null,
  originalName: string | null = null,
): McpValidation & { text?: string } {
  const targetKey = (entry ? entry.name : originalName) ?? "";
  if (!targetKey.trim()) return { ok: false, error: "服务器名称不能为空" };

  let parsed: Record<string, unknown> = {};
  const text = raw.trim();
  if (text) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch (err) {
      return { ok: false, error: `当前 JSON 无法解析：${(err as Error).message}` };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "顶层必须是 JSON 对象" };
    }
  }

  const serversRecord = parsed.mcpServers;
  const servers: Record<string, Record<string, unknown>> =
    serversRecord && typeof serversRecord === "object" && !Array.isArray(serversRecord)
      ? { ...(serversRecord as Record<string, Record<string, unknown>>) }
      : {};

  if (entry) {
    if (entry.name !== originalName && servers[entry.name] !== undefined) {
      return { ok: false, error: `服务器「${entry.name}」已存在` };
    }
    const next: Record<string, unknown> = {};
    if (entry.transport === "stdio") next.command = entry.command;
    else next.url = entry.url;
    if (entry.args.length) next.args = entry.args;
    if (entry.exposure) next.exposure = entry.exposure;
    if (!entry.enabled) next.enabled = false;
    // env：显式传入则替换；未传（开关切换 / 表单编辑）时保留原条目的 env（可能含密钥，不能丢）
    if (entry.env && Object.keys(entry.env).length) {
      next.env = { ...entry.env };
    } else {
      const base = servers[originalName ?? entry.name];
      const baseEnv = base?.env;
      if (baseEnv && typeof baseEnv === "object" && !Array.isArray(baseEnv)) next.env = { ...baseEnv };
    }
    servers[entry.name] = next;
  }
  if (originalName && originalName !== (entry?.name ?? "")) delete servers[originalName];

  parsed.mcpServers = servers;
  const out = `${JSON.stringify(parsed, null, 2)}\n`;
  const check = validateMcpConfigText(out);
  if (!check.ok) return { ok: false, error: check.error };
  return { ok: true, text: out };
}
