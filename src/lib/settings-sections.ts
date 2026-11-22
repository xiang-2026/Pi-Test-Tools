// 系统设置分区定义：服务端路由（校验 ?section=）与客户端页面共用，本模块不得带 "use client"。
// 注：原「界面文案」独立分区已并入「用例 Flow 设置」的文案配置子项，不再单独成区。
export type SettingsSectionId = "model" | "parse" | "knowledge" | "workflow" | "agent" | "skills" | "mcp";

export const SETTINGS_SECTION_IDS: readonly SettingsSectionId[] = [
  "model",
  "parse",
  "knowledge",
  "workflow",
  "agent",
  "skills",
  "mcp",
];

export function isSettingsSectionId(value: unknown): value is SettingsSectionId {
  return typeof value === "string" && (SETTINGS_SECTION_IDS as readonly string[]).includes(value);
}
