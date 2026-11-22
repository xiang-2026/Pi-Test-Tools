"use server";

import { revalidatePath } from "next/cache";
import {
  createModel,
  deleteModel,
  getActiveModel,
  getModel,
  listModels,
  setActiveModel,
  updateModel,
  type ModelInput,
} from "@/lib/queries";

/** 客户端可见的模型信息：不回传 api_key 明文，仅回传是否已配置。 */
export interface ClientModel {
  id: string;
  name: string;
  model: string;
  baseUrl: string;
  hasApiKey: boolean;
  active: boolean;
  updatedAt: string;
}

export interface SaveModelInput {
  name: string;
  model: string;
  baseUrl: string;
  /** 留空字符串表示沿用原值（编辑时）；新建时为空则回退 .env 的 LLM_API_KEY。 */
  apiKey?: string;
}

function toClient(row: ReturnType<typeof listModels>[number], activeId: string | null): ClientModel {
  return {
    id: row.id,
    name: row.name,
    model: row.model,
    baseUrl: row.base_url ?? "",
    hasApiKey: Boolean(row.api_key?.trim()),
    active: activeId === row.id,
    updatedAt: row.updated_at,
  };
}

export async function fetchModelsAction(): Promise<ClientModel[]> {
  const activeId = getActiveModel()?.id ?? null;
  return listModels().map((row) => toClient(row, activeId));
}

/** 新建或编辑模型；返回模型 id。 */
export async function saveModelAction(id: string | null, input: SaveModelInput): Promise<string> {
  if (!input.name.trim()) throw new Error("请输入模型名称");
  if (!input.model.trim()) throw new Error("请输入模型 ID");
  const payload: ModelInput = {
    name: input.name.trim(),
    model: input.model.trim(),
    baseUrl: input.baseUrl.trim() || undefined,
    apiKey: input.apiKey,
  };
  let modelId: string;
  if (id) {
    updateModel(id, payload);
    modelId = id;
  } else {
    modelId = createModel(payload);
    // 首个模型自动设为激活，保证「当前使用的模型」始终有值
    if (listModels().length === 1) setActiveModel(modelId);
  }
  revalidatePath("/models");
  revalidatePath("/production");
  return modelId;
}

export async function deleteModelAction(id: string): Promise<void> {
  deleteModel(id);
  revalidatePath("/models");
  revalidatePath("/production");
}

export async function setActiveModelAction(id: string): Promise<void> {
  setActiveModel(id);
  revalidatePath("/models");
  revalidatePath("/production");
}

// 连接验证：使用表单填写的模型/接口/Key 发起一次最小 chat/completions 请求，判断是否联通。
export interface TestModelInput {
  model: string;
  baseUrl: string;
  apiKey: string;
}

export interface TestModelResult {
  ok: boolean;
  message: string;
  latencyMs: number;
}

const TEST_MODEL_TIMEOUT_MS = 15_000;

// 同步远端模型列表（OpenAI 兼容 GET /models）：填好 Key 后拉取，供模型 ID 下拉手动选择。
// 凭证解析优先级：显式传入（新建表单/行内新输入的 Key）> 已保存模型记录 > .env；Key 明文不回传客户端。
export interface SyncModelsInput {
  modelId?: string;
  baseUrl?: string;
  apiKey?: string;
}

export interface SyncModelsResult {
  ok: boolean;
  modelIds: string[];
  message?: string;
}

const SYNC_MODELS_TIMEOUT_MS = 15_000;

export async function syncModelsAction(input: SyncModelsInput): Promise<SyncModelsResult> {
  let baseUrl = input.baseUrl?.trim() ?? "";
  let apiKey = input.apiKey?.trim() ?? "";
  if (input.modelId) {
    const row = getModel(input.modelId);
    if (row) {
      baseUrl = baseUrl || row.base_url?.trim() || "";
      apiKey = apiKey || row.api_key?.trim() || "";
    }
  }
  if (!apiKey) apiKey = process.env.LLM_API_KEY?.trim() ?? "";
  if (!apiKey) {
    return { ok: false, modelIds: [], message: "请先填写 API Key 后再同步" };
  }
  const url = `${(baseUrl || "https://api.openai.com/v1").replace(/\/$/, "")}/models`;
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(SYNC_MODELS_TIMEOUT_MS),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      return {
        ok: false,
        modelIds: [],
        message: `拉取失败 (${res.status})：${body.slice(0, 160) || "无响应内容"}`,
      };
    }
    const data = (await res.json()) as { data?: Array<{ id?: string }> };
    const modelIds = Array.from(
      new Set((data.data ?? []).map((m) => m.id?.trim()).filter((id): id is string => Boolean(id))),
    ).sort();
    if (!modelIds.length) {
      return { ok: false, modelIds: [], message: "接口未返回模型列表" };
    }
    return { ok: true, modelIds };
  } catch (err) {
    return {
      ok: false,
      modelIds: [],
      message: err instanceof Error ? err.message : "拉取失败",
    };
  }
}

export async function testModelAction(input: TestModelInput): Promise<TestModelResult> {
  const started = Date.now();
  const baseUrl = input.baseUrl.trim() || "https://api.openai.com/v1";
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${input.apiKey}`,
      },
      body: JSON.stringify({
        model: input.model,
        temperature: 0,
        max_tokens: 8,
        messages: [{ role: "user", content: "ping" }],
      }),
      signal: AbortSignal.timeout(TEST_MODEL_TIMEOUT_MS),
    });
    const latencyMs = Date.now() - started;
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      return {
        ok: false,
        message: `请求失败 (${res.status})：${body.slice(0, 200) || "无响应内容"}`,
        latencyMs,
      };
    }
    return { ok: true, message: "连接成功", latencyMs };
  } catch (err) {
    const latencyMs = Date.now() - started;
    const message = err instanceof Error ? err.message : "未知错误";
    return { ok: false, message: message || "连接失败", latencyMs };
  }
}
