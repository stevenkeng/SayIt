// Fork：AI 整理的思考強度與 Claude 5.x 的思考規則（獨立檔：store 用到，不受 llmProvider 的測試替身影響）

/** Fork：設定頁的思考強度。"off" 最快；不能關思考的模型改用最低強度 */
export type ThinkingLevel = "off" | "low" | "medium" | "high";
export const THINKING_LEVEL_LIST: ThinkingLevel[] = ["off", "low", "medium", "high"];
/** "minimal" 只在內部用：OpenRouter 模型拒絕關閉思考（"none"）時，用最低強度重送一次 */
export type RequestThinkingLevel = ThinkingLevel | "minimal";

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && (THINKING_LEVEL_LIST as string[]).includes(value);
}

/**
 * Claude 5.x 的思考規則（2026-12 官方文件）：
 * - alwaysOn：Opus 5.5 不能關思考，只能調 effort（送 disabled 回 400）
 * - betweenTools：Sonnet 5.5 關思考要送 {type: "between_tools"}（送 disabled 回 400）
 * - alwaysOff：Haiku 5.x 開思考時推理文字會混進回答（2026-11-13 原作者實測），一律關閉
 * - optional：Opus 5、Sonnet 5 可用 disabled 關閉（effort 要在 high 以下）
 * 直連 id（claude-opus-5-5）與 OpenRouter slug（anthropic/claude-opus-5.5）都適用。
 */
export type ClaudeThinkingRule = "alwaysOn" | "betweenTools" | "alwaysOff" | "optional";

export function getClaudeThinkingRule(apiModelName: string): ClaudeThinkingRule | null {
  const name = apiModelName.replace(/^anthropic\//, "").replace(/\./g, "-");
  if (/^claude-opus-5-5(-|$)/.test(name)) return "alwaysOn";
  if (/^claude-sonnet-5-5(-|$)/.test(name)) return "betweenTools";
  if (/^claude-haiku-5(-|$)/.test(name)) return "alwaysOff";
  if (/^claude-(opus|sonnet)-5(-|$)/.test(name)) return "optional";
  return null;
}
