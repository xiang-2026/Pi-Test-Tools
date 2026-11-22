// Agent 执行权限（对齐 ZCode 权限模式，保留两档）：
// - build「变更前确认」：所有改动先确认（默认）；
// - yolo「完全访问」：减少确认，改动直接生效。
// 客户端与服务端共用，不依赖 node 模块。

export type PermissionMode = "build" | "yolo";

export interface PermissionState {
  mode: PermissionMode;
}

export const DEFAULT_PERMISSION: PermissionState = { mode: "build" };

export const PERMISSION_MODES: readonly PermissionMode[] = ["build", "yolo"];

export const PERMISSION_MODE_LABELS: Record<PermissionMode, string> = {
  build: "变更前确认",
  yolo: "完全访问",
};

/** 服务端入参兜底：缺失或非法时回退默认（变更前确认）。 */
export function normalizePermission(input: unknown): PermissionState {
  if (!input || typeof input !== "object") return { ...DEFAULT_PERMISSION };
  return { mode: (input as { mode?: unknown }).mode === "yolo" ? "yolo" : "build" };
}
