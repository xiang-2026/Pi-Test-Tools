// 文档解析设置（服务端）：解析方式与应用范围保存在 app_settings，未设置时取默认值。
// DB 未就绪（如构建期）时同样回退默认值，保证 import 该模块的路径不会抛错。

import { getSetting, setSetting } from "../queries";
import {
  ALL_PARSE_SCOPES,
  DEFAULT_PARSE_METHOD,
  isParseMethod,
  isParseScope,
  type ParseMethod,
  type ParseScopeId,
} from "./scopes";

export const PARSE_METHOD_SETTING_KEY = "doc_parse_method";
export const PARSE_SCOPES_SETTING_KEY = "doc_parse_scopes";

function readSetting(key: string): string | null {
  try {
    return getSetting(key);
  } catch {
    return null;
  }
}

/** 当前解析方式：设置页保存值 → 环境变量 DOC_PARSE_METHOD → 默认 markitdown。 */
export function getParseMethod(): ParseMethod {
  const saved = readSetting(PARSE_METHOD_SETTING_KEY);
  if (isParseMethod(saved)) return saved;
  const env = process.env.DOC_PARSE_METHOD?.trim();
  if (isParseMethod(env)) return env;
  return DEFAULT_PARSE_METHOD;
}

export function setParseMethod(method: ParseMethod): void {
  if (!isParseMethod(method)) throw new Error("未知的解析方式");
  setSetting(PARSE_METHOD_SETTING_KEY, method);
}

/** 启用了所选解析方式的入口；未设置时全部启用。 */
export function getEnabledParseScopes(): ParseScopeId[] {
  const raw = readSetting(PARSE_SCOPES_SETTING_KEY);
  if (raw === null) return [...ALL_PARSE_SCOPES];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [...ALL_PARSE_SCOPES];
    return parsed.filter(isParseScope);
  } catch {
    return [...ALL_PARSE_SCOPES];
  }
}

export function setEnabledParseScopes(ids: ParseScopeId[]): void {
  const unique = Array.from(new Set(ids.filter(isParseScope)));
  setSetting(PARSE_SCOPES_SETTING_KEY, JSON.stringify(unique));
}

export function isParseScopeEnabled(id: ParseScopeId): boolean {
  return getEnabledParseScopes().includes(id);
}
