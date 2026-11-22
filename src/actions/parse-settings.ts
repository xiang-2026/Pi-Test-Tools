"use server";

import { get } from "@/lib/db";
import { getSetting, setSetting } from "@/lib/queries";
import { detectMarkItDown, peekMarkItDownStatus, type MarkItDownStatus } from "@/lib/parse/markitdown";
import {
  MINERU_TOKEN_SETTING_KEY,
  getMinerUConfig,
  verifyMinerUToken,
  type MinerUMode,
  type MinerUTokenSource,
  type MinerUVerifyResult,
} from "@/lib/parse/mineru";
import { getEnabledParseScopes, getParseMethod, setEnabledParseScopes, setParseMethod } from "@/lib/parse/settings";
import { isParseMethod, isParseScope, type ParseMethod, type ParseScopeId } from "@/lib/parse/scopes";

/** MinerU 展示信息：不回传 Token 明文，仅回传掩码与来源。 */
export interface MinerUSettings {
  configured: boolean;
  tokenSource: MinerUTokenSource;
  /** 实际将使用的模式：precise（精准解析，需 Token）/ agent（轻量解析，无需 Token）/ none */
  mode: MinerUMode;
  /** 形如 ****abcd 的掩码；未配置为 null */
  tokenMasked: string | null;
  baseUrl: string;
  modelVersion: string;
  updatedAt: string | null;
}

/** 设置页「文档解析」的完整状态。markitdown 为 null 表示尚未检测（需另行调用 detectMarkItDownAction）。 */
export interface ParseSettings {
  method: ParseMethod;
  enabledScopes: ParseScopeId[];
  markitdown: MarkItDownStatus | null;
  mineru: MinerUSettings;
}

function mask(token: string): string {
  return token.length <= 4 ? "****" : `****${token.slice(-4)}`;
}

function mineruSettings(): MinerUSettings {
  const cfg = getMinerUConfig();
  let updatedAt: string | null = null;
  if (cfg.tokenSource === "settings") {
    try {
      // 复用 app_settings 的 updated_at 作为「最后保存时间」
      updatedAt = get<{ updated_at: string }>(`SELECT updated_at FROM app_settings WHERE key = ?`, [MINERU_TOKEN_SETTING_KEY])?.updated_at ?? null;
    } catch {
      updatedAt = null;
    }
  }
  return {
    configured: cfg.configured,
    tokenSource: cfg.tokenSource,
    mode: cfg.mode,
    tokenMasked: cfg.configured ? mask(cfg.token) : null,
    baseUrl: cfg.baseUrl,
    modelVersion: cfg.modelVersion,
    updatedAt,
  };
}

/**
 * 读取文档解析设置。默认不拉起 MarkItDown 检测子进程（只回传缓存结果，可能为 null），
 * 保证设置弹窗秒开；检测由前端在进入「文档解析」页后异步调用 detectMarkItDownAction。
 */
export async function fetchParseSettingsAction(detect = false): Promise<ParseSettings> {
  return {
    method: getParseMethod(),
    enabledScopes: getEnabledParseScopes(),
    markitdown: detect ? await detectMarkItDown() : peekMarkItDownStatus(),
    mineru: mineruSettings(),
  };
}

/** 切换解析方式；立即生效。 */
export async function saveParseMethodAction(method: string): Promise<ParseSettings> {
  if (!isParseMethod(method)) throw new Error("未知的解析方式");
  setParseMethod(method);
  return fetchParseSettingsAction();
}

/** 保存启用所选解析方式的入口列表；未勾选的入口使用内置本地解析。 */
export async function saveParseScopesAction(ids: string[]): Promise<ParseSettings> {
  setEnabledParseScopes(ids.filter(isParseScope));
  return fetchParseSettingsAction();
}

/** 重新检测 MarkItDown 可用性（绕过缓存）。 */
export async function detectMarkItDownAction(): Promise<MarkItDownStatus> {
  return detectMarkItDown(true);
}

// ---------- MinerU Token ----------

export async function fetchMinerUSettingsAction(): Promise<MinerUSettings> {
  return mineruSettings();
}

/** 保存 Token 到 app_settings；立即生效，无需重启。 */
export async function saveMinerUTokenAction(token: string): Promise<MinerUSettings> {
  const value = token.trim();
  if (!value) throw new Error("请输入 MinerU API Token");
  if (/\s/.test(value)) throw new Error("Token 不应包含空白字符");
  setSetting(MINERU_TOKEN_SETTING_KEY, value);
  return mineruSettings();
}

/** 清除设置页保存的 Token；若 .env 配置了 MINERU_API_TOKEN 则回退使用它。 */
export async function clearMinerUTokenAction(): Promise<MinerUSettings> {
  if (getSetting(MINERU_TOKEN_SETTING_KEY) !== null) setSetting(MINERU_TOKEN_SETTING_KEY, "");
  return mineruSettings();
}

/** 校验 Token（不消耗解析额度）。传入 token 时校验该值，否则校验当前生效的 Token。 */
export async function testMinerUTokenAction(token?: string): Promise<MinerUVerifyResult> {
  const cfg = getMinerUConfig();
  const value = token?.trim() || cfg.token;
  if (!value) return { ok: false, message: "未配置 Token", latencyMs: 0 };
  return verifyMinerUToken(value, cfg.baseUrl);
}
