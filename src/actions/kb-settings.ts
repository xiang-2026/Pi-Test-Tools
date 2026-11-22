"use server";

// 知识库设置 Server Actions：设置页「知识库」分区读取与保存。

import {
  getKbVisionLimitValue,
  setKbVisionLimitValue,
  type KbVisionLimitValue,
} from "@/lib/kb/settings";

export interface KbSettings {
  /** 检索阶段传给模型的图片上限："3" | "5" | "10" | "unlimited"。 */
  visionImageLimit: KbVisionLimitValue;
}

export async function fetchKbSettingsAction(): Promise<KbSettings> {
  return { visionImageLimit: getKbVisionLimitValue() };
}

/** 保存检索图片上限；立即生效（下一次检索阶段按新上限取图）。 */
export async function saveKbVisionLimitAction(value: string): Promise<KbSettings> {
  setKbVisionLimitValue(value as KbVisionLimitValue);
  return fetchKbSettingsAction();
}
