// 知识库设置（服务端）：保存在 app_settings，未设置时取默认值。
// DB 未就绪（如构建期）时回退默认值，保证 import 该模块的路径不会抛错。

import { getSetting, setSetting } from "../queries";

export const KB_VISION_LIMIT_SETTING_KEY = "kb_vision_image_limit";

/** 检索图片上限的可选值：3 / 5 / 10 / 不限制。 */
export const KB_VISION_LIMIT_OPTIONS = [
  { value: "3", label: "3 张" },
  { value: "5", label: "5 张" },
  { value: "10", label: "10 张" },
  { value: "unlimited", label: "不限制" },
] as const;

export type KbVisionLimitValue = (typeof KB_VISION_LIMIT_OPTIONS)[number]["value"];

const DEFAULT_VALUE: KbVisionLimitValue = "3";

export function isKbVisionLimitValue(value: unknown): value is KbVisionLimitValue {
  return KB_VISION_LIMIT_OPTIONS.some((o) => o.value === value);
}

/** 当前设置值：设置页保存值 → 环境变量 RAG_VISION_IMAGE_LIMIT（若为合法枚举）→ 默认 3 张。 */
export function getKbVisionLimitValue(): KbVisionLimitValue {
  try {
    const saved = getSetting(KB_VISION_LIMIT_SETTING_KEY);
    if (isKbVisionLimitValue(saved)) return saved;
  } catch {
    /* DB 未就绪时回退 */
  }
  const env = process.env.RAG_VISION_IMAGE_LIMIT?.trim();
  if (isKbVisionLimitValue(env)) return env;
  return DEFAULT_VALUE;
}

export function setKbVisionLimitValue(value: KbVisionLimitValue): void {
  if (!isKbVisionLimitValue(value)) throw new Error("未知的检索图片上限");
  setSetting(KB_VISION_LIMIT_SETTING_KEY, value);
}

/** 检索阶段传给模型的图片数量上限：不限制时为 Infinity（实际仍受检索结果条数约束）。 */
export function kbVisionImageLimit(): number {
  const value = getKbVisionLimitValue();
  return value === "unlimited" ? Infinity : Number(value);
}
