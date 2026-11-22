// MCP 服务器配置读写（服务端）：与 Pi 的 mcp.json 完全同构，可直接粘贴其他 MCP 客户端的配置。
// 全局：<agentDir>/mcp.json（~/.pi/agent/mcp.json）
// 项目：<cwd>/.pi/mcp.json（Pi 仅在项目受信任后读取；本应用只读展示，不修改仓库文件）
// 注意：本模块依赖 node:fs 与 Pi SDK，只能被服务端模块引用；客户端请用 ./mcp-shared。

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  validateMcpConfigText,
  type McpConfigSnapshot,
  type McpServerView,
  type McpValidation,
} from "./mcp-shared";

export type { McpConfigSnapshot, McpServerView, McpValidation } from "./mcp-shared";
export { MCP_CONFIG_TEMPLATE, MCP_EXPOSURES, validateMcpConfigText } from "./mcp-shared";

interface RawServer {
  command?: unknown;
  url?: unknown;
  args?: unknown;
  enabled?: unknown;
  exposure?: unknown;
  env?: unknown;
}

function globalConfigPath(): string {
  return join(getAgentDir(), "mcp.json");
}

function projectConfigPath(cwd = process.cwd()): string {
  return join(cwd, ".pi", "mcp.json");
}

function readText(path: string): { exists: boolean; text: string } {
  if (!existsSync(path)) return { exists: false, text: "" };
  try {
    return { exists: true, text: readFileSync(path, "utf8") };
  } catch {
    return { exists: false, text: "" };
  }
}

function toView(name: string, raw: RawServer, scope: "global" | "project", source: string): McpServerView {
  const isHttp = typeof raw.url === "string" && raw.url.length > 0;
  const args = Array.isArray(raw.args) ? raw.args.filter((a): a is string => typeof a === "string") : [];
  const rawEnv = raw.env;
  const envKeys =
    rawEnv && typeof rawEnv === "object" && !Array.isArray(rawEnv)
      ? Object.keys(rawEnv as Record<string, unknown>)
      : [];
  return {
    name,
    transport: isHttp ? "http" : "stdio",
    target: isHttp ? String(raw.url) : typeof raw.command === "string" ? raw.command : "(未配置)",
    args,
    enabled: raw.enabled !== false,
    exposure: typeof raw.exposure === "string" ? raw.exposure : "codemode",
    scope,
    source,
    ...(envKeys.length ? { envKeys } : {}),
  };
}

function collectServers(rawText: string, scope: "global" | "project", source: string): McpServerView[] {
  if (!rawText.trim()) return [];
  const parsed = JSON.parse(rawText) as { mcpServers?: Record<string, RawServer> };
  const servers = parsed?.mcpServers;
  if (!servers || typeof servers !== "object") return [];
  return Object.entries(servers)
    .filter(([, value]) => value && typeof value === "object")
    .map(([name, value]) => toView(name, value as RawServer, scope, source));
}

/** 读取全局与项目配置及其中的服务器清单。 */
export function readMcpConfig(cwd = process.cwd()): McpConfigSnapshot {
  const globalPath = globalConfigPath();
  const projectPath = projectConfigPath(cwd);
  const global = readText(globalPath);
  const project = readText(projectPath);

  let servers: McpServerView[] = [];
  let error: string | undefined;
  try {
    servers = [
      ...collectServers(global.text, "global", globalPath),
      ...collectServers(project.text, "project", projectPath),
    ];
  } catch (err) {
    error = (err as Error).message || "mcp.json 解析失败";
  }

  return {
    globalPath,
    projectPath,
    projectExists: project.exists,
    globalRaw: global.text,
    projectRaw: project.text,
    servers,
    ...(error ? { error } : {}),
  };
}

/** 写入全局 mcp.json（凭据可能在其中，权限收紧为 0600）。 */
export function saveGlobalMcpConfig(raw: string): McpValidation {
  const check = validateMcpConfigText(raw);
  if (!check.ok) return check;
  const path = globalConfigPath();
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, raw.trim() ? `${raw.trim()}\n` : "{}\n", { encoding: "utf8", mode: 0o600 });
  } catch (err) {
    return { ok: false, error: `写入失败：${(err as Error).message}` };
  }
  return { ok: true };
}
