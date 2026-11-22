"use server";

// 系统设置 → MCP 服务器：读取 / 保存全局 mcp.json。
// MCP 由 Pi 内置扩展提供，配置写入后对新建立的 Pi 会话生效（无需重启服务，但进行中的会话不回溯）。

import { readMcpConfig, saveGlobalMcpConfig, validateMcpConfigText, type McpConfigSnapshot } from "@/lib/mcp-config";

export async function getMcpConfigAction(): Promise<McpConfigSnapshot> {
  return readMcpConfig();
}

export async function validateMcpConfigAction(raw: string): Promise<{ ok: boolean; error?: string }> {
  return validateMcpConfigText(raw);
}

export async function saveMcpConfigAction(raw: string): Promise<{ ok: boolean; error?: string }> {
  return saveGlobalMcpConfig(raw);
}
