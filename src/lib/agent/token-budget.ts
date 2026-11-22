// Token 预算工具：评审分片与修复轮瘦身的容量估算。
// LlmConfig 不发送 max_tokens（OpenAI 兼容通道靠服务端默认值），单请求过大时
// 输出截断风险随之上升（PI_MAX_TOKENS 只约束 Pi 通道），因此在组装侧控制输入体量。

/** 评审分片：单片用例部分的 token 预算（片头另计）。片头每片重复，预算取大减少片数。 */
export const REVIEW_SHARD_CASE_BUDGET = 14_000;
/** 评审分片并发数：过高易触发提供方限流。 */
export const REVIEW_CONCURRENCY = 2;
/** 低于该体量不分片，保持单请求评审（行为与既有路径一致）。 */
export const REVIEW_SINGLE_MAX = 16_000;

/**
 * 轻量 token 估算：CJK 字符约 1 token/字，ASCII 约 4 字符/token。
 * 只用于切片预算，不追求精确；中文为主的 JSON 场景误差可接受。
 */
export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    // CJK 统一表意文字 + 常用中文标点区间
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++;
    } else {
      other++;
    }
  }
  return cjk + Math.ceil(other / 4);
}

/** 按预算把文本截断到 token 上限，超限时追加截断标记。 */
export function capText(text: string, maxTokens: number, mark = "（内容过长，已截断）"): string {
  const total = estimateTokens(text);
  if (total <= maxTokens) return text;
  // 按估算比例粗切后再逐次收缩复核，不做精确二分（预算用途允许少量误差）
  let hi = Math.max(0, Math.floor((maxTokens / total) * text.length));
  while (hi > 0 && estimateTokens(text.slice(0, hi)) > maxTokens) hi = Math.floor(hi * 0.9);
  return `${text.slice(0, hi)}\n${mark}`;
}
