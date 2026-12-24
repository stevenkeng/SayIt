// Fork：fork 加的模型、價格與服務判斷。modelRegistry.ts（上游檔案）只把這裡的清單接在後面，
// 從上游 merge 時不會衝突。這個檔案不能 import modelRegistry 的值（只能 import type），不然會循環載入。
import type { SupportedLocale, TranscriptionLocale } from "../i18n/languageConfig";
import type { LlmModelConfig, LlmProviderId, WhisperModelConfig } from "./modelRegistry";
import { anthropicModelConfig, type AnthropicModelId } from "./anthropicCatalog";

// ── 以 model id 前綴標示服務 ─────────────────────────
// OpenRouter 可用任何模型 slug（LLM 與語音轉錄共用一把金鑰）；Deepgram 只做語音轉錄。

export const OPENROUTER_MODEL_PREFIX = "openrouter:";
export const DEEPGRAM_MODEL_PREFIX = "deepgram:";

export type OpenRouterModelId = `openrouter:${string}`;
export type DeepgramModelId = `deepgram:${string}`;

/** 語音轉錄服務 */
export type SttProviderId = "groq" | "openrouter" | "deepgram";

/** 鑰匙圈／設定檔裡每把金鑰的服務 id */
export type ApiKeyProviderId = LlmProviderId | "deepgram";

export function isOpenRouterModelId(id: string): id is OpenRouterModelId {
  return typeof id === "string" && id.startsWith(OPENROUTER_MODEL_PREFIX) && id.length > OPENROUTER_MODEL_PREFIX.length;
}

export function isDeepgramModelId(id: string): id is DeepgramModelId {
  return typeof id === "string" && id.startsWith(DEEPGRAM_MODEL_PREFIX) && id.length > DEEPGRAM_MODEL_PREFIX.length;
}

/** 送給服務的模型名稱（去掉 fork 用的前綴） */
export function getApiModelName(id: string): string {
  if (isOpenRouterModelId(id)) return id.slice(OPENROUTER_MODEL_PREFIX.length);
  if (isDeepgramModelId(id)) return id.slice(DEEPGRAM_MODEL_PREFIX.length);
  return id;
}

/**
 * Deepgram 的語言代碼（BCP-47）。繁中／簡中要分開送；廣東話用 zh-HK（Deepgram 的粵語代碼）。
 * 「自動偵測」改用介面語言，不送 detect_language：Deepgram 的偵測把國語判成日文（ja），
 * 回傳空白（2026-12-09 實測）。zh-TW 模型對中英夾雜處理得好。
 */
export function getDeepgramLanguageCode(
  locale: TranscriptionLocale,
  interfaceLocale: SupportedLocale,
): string {
  switch (locale) {
    case "auto":
      return interfaceLocale;
    case "yue":
      return "zh-HK";
    default:
      return locale;
  }
}

export function getSttProviderForModel(id: string): SttProviderId {
  if (isOpenRouterModelId(id)) return "openrouter";
  if (isDeepgramModelId(id)) return "deepgram";
  return "groq";
}

export type ForkLlmModelId = AnthropicModelId | OpenRouterModelId;

export type ForkWhisperModelId = OpenRouterModelId | DeepgramModelId;

// ── 模型清單 ──────────────────────────────────────────────

export const FORK_LLM_MODEL_LIST: LlmModelConfig[] = [
  // ── Anthropic（付費）──
  // 還沒抓到官方清單時（沒有網路、剛裝好）才靠這幾個；新模型由 anthropicCatalog.ts 自動帶入，不用加在這裡
  {
    id: "claude-sonnet-5-5",
    providerId: "anthropic",
    freeTier: "none",
    displayName: "Claude Sonnet 5.5",
    badgeKey: "settings.modelBadge.premium",
    speedTps: 0,
    inputCostPerMillion: 2.0,
    outputCostPerMillion: 10.0,
    freeQuotaRpd: 0,
    freeQuotaTpd: 0,
    isDefault: false,
  },
  {
    id: "claude-opus-5-5",
    providerId: "anthropic",
    freeTier: "none",
    displayName: "Claude Opus 5.5",
    badgeKey: "settings.modelBadge.premium",
    speedTps: 0,
    inputCostPerMillion: 4.0,
    outputCostPerMillion: 20.0,
    freeQuotaRpd: 0,
    freeQuotaTpd: 0,
    isDefault: false,
  },
  // 上一代 Opus／Sonnet 可以關閉思考，關閉時比 5.5 快（id 取自官方模型表，2026-12-09）
  {
    id: "claude-opus-5",
    providerId: "anthropic",
    freeTier: "none",
    displayName: "Claude Opus 5",
    badgeKey: "settings.modelBadge.premium",
    speedTps: 0,
    inputCostPerMillion: 5.0,
    outputCostPerMillion: 25.0,
    freeQuotaRpd: 0,
    freeQuotaTpd: 0,
    isDefault: false,
  },
  {
    id: "claude-sonnet-5",
    providerId: "anthropic",
    freeTier: "none",
    displayName: "Claude Sonnet 5",
    badgeKey: "settings.modelBadge.premium",
    speedTps: 0,
    inputCostPerMillion: 2.0,
    outputCostPerMillion: 10.0,
    freeQuotaRpd: 0,
    freeQuotaTpd: 0,
    isDefault: false,
  },
  // ── OpenRouter（付費；清單外的模型可在設定頁輸入 slug）──
  // slug 與價格取自 https://openrouter.ai/api/v1/models（2026-12-08）
  openRouterPreset("anthropic/claude-haiku-5.5", "Claude Haiku 5.5", "settings.modelBadge.fastCheap", 0.1, 0.5, true),
  openRouterPreset("anthropic/claude-sonnet-5.5", "Claude Sonnet 5.5", "settings.modelBadge.premium", 2.0, 10.0),
  openRouterPreset("anthropic/claude-opus-5.5", "Claude Opus 5.5", "settings.modelBadge.premium", 4.0, 20.0),
  openRouterPreset("anthropic/claude-opus-5", "Claude Opus 5", "settings.modelBadge.premium", 5.0, 25.0),
  openRouterPreset("anthropic/claude-sonnet-5", "Claude Sonnet 5", "settings.modelBadge.premium", 2.0, 10.0),
  openRouterPreset("google/gemini-3.5-flash-lite", "Gemini 3.5 Flash-Lite", "settings.modelBadge.fastCheap", 0.3, 2.5),
  openRouterPreset("qwen/qwen3.8-27b", "Qwen3.8 27B", "settings.modelBadge.fastCheap", 0.06, 1.96),
];

function openRouterPreset(
  slug: string,
  displayName: string,
  badgeKey: string,
  inputCostPerMillion: number,
  outputCostPerMillion: number,
  isDefault = false,
): LlmModelConfig {
  return {
    id: `${OPENROUTER_MODEL_PREFIX}${slug}`,
    providerId: "openrouter",
    freeTier: "none",
    displayName,
    badgeKey,
    speedTps: 0,
    inputCostPerMillion,
    outputCostPerMillion,
    freeQuotaRpd: 0,
    freeQuotaTpd: 0,
    isDefault,
  };
}

/** 清單外的模型：Anthropic 官方清單上的，或任何 OpenRouter slug（價格未知時是 0） */
export function customLlmModelConfig(id: string): LlmModelConfig | undefined {
  if (!isOpenRouterModelId(id)) return anthropicModelConfig(id);
  return {
    id,
    providerId: "openrouter",
    freeTier: "none",
    displayName: getApiModelName(id),
    badgeKey: "settings.modelBadge.custom",
    speedTps: 0,
    inputCostPerMillion: 0,
    outputCostPerMillion: 0,
    freeQuotaRpd: 0,
    freeQuotaTpd: 0,
    isDefault: false,
  };
}

export const FORK_WHISPER_MODEL_LIST: WhisperModelConfig[] = [
  // ── OpenRouter（slug 與每小時價格取自 /api/v1/models?output_modalities=transcription，2026-12-08）──
  sttPreset("openrouter:openai/whisper-large-v3", "Whisper Large V3", 0.027, true),
  sttPreset("openrouter:openai/gpt-4o-transcribe", "GPT-4o Transcribe", 0),
  sttPreset("openrouter:deepgram/nova-3", "Deepgram Nova-3", 0.258),
  sttPreset("openrouter:x-ai/grok-stt-2.0", "Grok STT 2.0", 0.1),
  // OpenRouter 的 Microsoft 模型以「每小時」標價（其他模型以每秒），$0.10/h 與 Microsoft 公告相同（2026-12-14）
  sttPreset("openrouter:microsoft/mai-transcribe-2.5", "MAI-Transcribe 2.5", 0.1),
  // 價格 0 = 未知：OpenRouter 列的單位和其他模型不同（2026-12-10）
  sttPreset("openrouter:qwen/qwen-audio-3.1-asr-flash", "Qwen-Audio 3.1 ASR Flash", 0),
  // ── Deepgram 直連（自己的 Deepgram 金鑰與免費額度）──
  sttPreset("deepgram:nova-3", "Nova-3", 0.258, true),
];

function sttPreset(
  id: ForkWhisperModelId,
  displayName: string,
  costPerHour: number,
  isDefault = false,
): WhisperModelConfig {
  return {
    id,
    displayName,
    costPerHour,
    freeQuotaRpd: 0,
    freeQuotaAudioSecondsPerDay: 0,
    isDefault,
  };
}

/** 清單外的語音模型：價格未知，顯示 0 */
export function customWhisperModelConfig(id: string): WhisperModelConfig | undefined {
  if (!isOpenRouterModelId(id) && !isDeepgramModelId(id)) return undefined;
  return sttPreset(id, getApiModelName(id), 0);
}
