// Fork：AI 整理的思考強度與 Claude 5.x 的思考規則（獨立檔：store 用到，不受 llmProvider 的測試替身影響）
import { getApiModelName } from "./modelRegistry";
import { findAnthropicCatalogModel, needsPlainRequest } from "./anthropicCatalog";

/** Fork：設定頁的思考強度。"off" 最快；不能關思考的模型改用最低強度 */
export type ThinkingLevel = "off" | "low" | "medium" | "high";
export const THINKING_LEVEL_LIST: ThinkingLevel[] = ["off", "low", "medium", "high"];
/** "minimal" 只在內部用：OpenRouter 模型拒絕關閉思考（"none"）時，用最低強度重送一次 */
export type RequestThinkingLevel = ThinkingLevel | "minimal";

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && (THINKING_LEVEL_LIST as string[]).includes(value);
}

/**
 * Claude 的思考規則。先看官方清單（anthropicCatalog）說模型接受什麼；清單裡沒有才看名稱：
 * - alwaysOn：Opus 5.5、5.6 世代與更新的模型不能關思考，只能調 effort（送 disabled 回 400）
 * - betweenTools：Sonnet 5.5 關思考要送 {type: "between_tools"}（送 disabled 回 400）
 * - alwaysOff：Haiku 5.x 開思考時推理文字會混進回答（2026-11-13 原作者實測），一律關閉
 * - optional：Opus 5、Sonnet 5 可用 disabled 關閉（effort 要在 high 以下）
 * - plain：拒絕過附加參數的模型，只送必要欄位
 * - null：4.5 以前的模型，不帶思考參數、可以送 temperature
 * 直連 id（claude-opus-5-5）與 OpenRouter slug（anthropic/claude-opus-5.5）都適用。
 */
export type ClaudeThinkingRule = "alwaysOn" | "betweenTools" | "alwaysOff" | "optional" | "plain";

export function getClaudeThinkingRule(apiModelName: string): ClaudeThinkingRule | null {
  const name = apiModelName.replace(/^anthropic\//, "").replace(/\./g, "-");
  // 只看直連的 id：OpenRouter 有自己的參數格式
  if (needsPlainRequest(apiModelName)) return "plain";
  const supported = findAnthropicCatalogModel(name)?.thinking;
  if (/^claude-haiku-5(-|$)/.test(name) && supported?.disabled !== false) return "alwaysOff";
  if (supported) {
    if (!supported.adaptive) return null;
    if (supported.disabled) return "optional";
    return supported.betweenTools ? "betweenTools" : "alwaysOn";
  }
  if (/^claude-sonnet-5-5(-|$)/.test(name)) return "betweenTools";
  if (/^claude-(opus|sonnet)-5(-\d{8})?$/.test(name)) return "optional";
  if (!name.startsWith("claude-") || /^claude-(3|(opus|sonnet|haiku)-4)(-|$)/.test(name)) return null;
  return "alwaysOn";
}

/** 一定會思考的模型：思考 token 照輸出計費，費用估不出來 */
export function isThinkingUnavoidable(model: string, isOpenRouter: boolean): boolean {
  const rule = getClaudeThinkingRule(getApiModelName(model));
  return rule === "alwaysOn" || rule === "plain" || (rule === "betweenTools" && isOpenRouter);
}

/** 400 而且錯誤提到我們附加的參數：這個模型不收，改送必要欄位（餘額不足也是 400，不能算） */
export function isAnthropicParameterRejection(status: number, body: string): boolean {
  return status === 400 && /thinking|effort|temperature|output_config|fallback/i.test(body);
}

export function claudeEffort(thinking: RequestThinkingLevel): "low" | "medium" | "high" {
  return thinking === "off" || thinking === "minimal" ? "low" : thinking;
}

/**
 * OpenRouter 的統一 reasoning 欄位（文件：openrouter.ai/docs/use-cases/reasoning-tokens）。
 * - Claude：不收 temperature 也不收 effort "none"；關閉用 {enabled: false}。
 *   Sonnet 5.5 在 OpenRouter 上標為強制思考，和 Opus 5.5 一樣關不掉，用最低強度。
 * - 其他模型：呼叫端有給 thinking 時才送 effort（"off" 送 "none"）；強制思考的模型會拒絕 "none"，
 *   enhancer 收到 400 時改送 "minimal"。沒給 thinking（學詞分析等）就不送，維持原作者的行為。
 * 回傳是否會思考（要放寬 max_tokens）。
 */
export function applyOpenRouterReasoning(
  body: Record<string, unknown>,
  model: string,
  requestedThinking: RequestThinkingLevel | undefined,
  temperature: number | undefined,
): boolean {
  const thinking = requestedThinking ?? "off";
  const slug = getApiModelName(model);
  const isClaude = slug.startsWith("anthropic/claude-");
  const rule = isClaude ? getClaudeThinkingRule(slug) : null;

  if (rule === "alwaysOn" || rule === "betweenTools") {
    body.reasoning = { effort: claudeEffort(thinking), exclude: true };
    return true;
  }
  if (rule === "alwaysOff") {
    body.reasoning = { enabled: false };
    return false;
  }
  // Claude 4.x 等：維持原作者的行為（送 temperature）
  if (rule === null && temperature !== undefined) body.temperature = temperature;
  if (isClaude) {
    if (thinking === "off" || thinking === "minimal") {
      body.reasoning = { enabled: false };
      return false;
    }
    body.reasoning = { effort: thinking, exclude: true };
    return true;
  }
  if (requestedThinking === undefined) return false;
  if (thinking === "off") {
    body.reasoning = { effort: "none" };
    return false;
  }
  body.reasoning = { effort: thinking, exclude: true };
  return true;
}
