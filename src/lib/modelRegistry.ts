import type { SupportedLocale, TranscriptionLocale } from "../i18n/languageConfig";

// ── LLM Provider ──────────────────────────────────────────

export type LlmProviderId = "groq" | "openai" | "anthropic" | "gemini" | "openrouter";

// ── Fork：以 model id 前綴標示服務 ─────────────────────────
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

export const DEFAULT_LLM_PROVIDER_ID: LlmProviderId = "groq";

// ── LLM 模型（文字整理用）────────────────────────────────

export type LlmModelId =
  | "qwen/qwen3.8-27b"
  | "openai/gpt-oss-120b"
  | "openai/gpt-oss-20b"
  | "gpt-6-luna"
  | "gpt-5.6-luna"
  | "claude-haiku-5-5"
  | "claude-haiku-4-5-20251001"
  | "claude-sonnet-5-5"
  | "claude-opus-5-5"
  | "claude-opus-5"
  | "claude-sonnet-5"
  | "gemini-3.5-flash-lite"
  | "gemini-3.6-flash"
  | OpenRouterModelId;

// ── Whisper 模型（語音轉錄用）─────────────────────────────

export type WhisperModelId =
  | "whisper-large-v3"
  | "whisper-large-v3-turbo"
  | OpenRouterModelId
  | DeepgramModelId;

interface BaseModelConfig {
  displayName: string;
  badgeKey: string;
  speedTps: number;
  inputCostPerMillion: number;
  outputCostPerMillion: number;
  freeQuotaRpd: number;
  freeQuotaTpd: number;
  isDefault: boolean;
}

/**
 * 免費專案能不能用（gh-71）：
 * - full：免費額度足夠日常使用
 * - limited：官方有免費層，但額度極小或依專案而異，免費專案常直接 429
 * - none：沒有免費層，必須在該平台開通付費
 */
export type FreeTierLevel = "full" | "limited" | "none";

export interface LlmModelConfig extends BaseModelConfig {
  id: LlmModelId;
  providerId: LlmProviderId;
  freeTier: FreeTierLevel;
}

export interface WhisperModelConfig {
  id: WhisperModelId;
  displayName: string;
  costPerHour: number;
  freeQuotaRpd: number;
  freeQuotaAudioSecondsPerDay: number;
  isDefault: boolean;
}

// ── 預設值 ────────────────────────────────────────────────

export const DEFAULT_LLM_MODEL_ID: LlmModelId = "qwen/qwen3.8-27b";
export const DEFAULT_WHISPER_MODEL_ID: WhisperModelId = "whisper-large-v3";

// ── 已下架模型 ID 映射（舊 → 新，用於自動遷移）──────────
// 每個 value 必須是「當前 registry 內存活的 id」或「map 內另一個 key」
// （getEffectiveLlmModelId 會迴圈解析、並保證回傳值存在於 registry）。
// 映射原則：同 provider 內遷移，避免觸發 useSettingsStore 的 provider 交叉驗證。

export const DECOMMISSIONED_MODEL_MAP: Record<string, string> = {
  // Groq — 2026-07-17 / 2026-08-16 下架潮
  "llama-3.3-70b-versatile": "qwen/qwen3.6-27b",
  "qwen/qwen3-32b": "qwen/qwen3.6-27b",
  "qwen-qwq-32b": "qwen/qwen3.6-27b",
  "moonshotai/kimi-k2-instruct": "qwen/qwen3.6-27b",
  "meta-llama/llama-4-scout-17b-16e-instruct": "openai/gpt-oss-20b",
  "llama-4-scout-17b-16e-instruct": "openai/gpt-oss-20b",
  "llama-4-maverick-17b-128e-instruct": "qwen/qwen3.6-27b",
  "meta-llama/llama-4-maverick-17b-128e-instruct": "qwen/qwen3.6-27b",
  "llama-3.1-8b-instant": "openai/gpt-oss-20b",
  "gpt-oss-120b": "openai/gpt-oss-120b",
  // Groq — qwen3.6 free／developer 層 2026-09-14 下架
  "qwen/qwen3.6-27b": "qwen/qwen3.8-27b",
  // Gemini — 2.5 世代汰換
  "gemini-2.5-flash": "gemini-3.5-flash",
  "gemini-2.5-flash-lite": "gemini-3.1-flash-lite",
  // Gemini — 3.5-flash 已被官方自動轉到 3.6-flash；3.1-flash-lite 官方替代 3.5-flash-lite
  "gemini-3.5-flash": "gemini-3.6-flash",
  "gemini-3.1-flash-lite": "gemini-3.5-flash-lite",
  // OpenAI
  "gpt-5.4-mini": "gpt-5.6-luna",
  // OpenAI — 5.4-nano 2027-04-01 下架，官方替代 6-luna
  "gpt-5.4-nano": "gpt-6-luna",
  // Anthropic — 3.5 Haiku 已於 2026-02-19 退役
  "claude-3-5-haiku-20241022": "claude-haiku-4-5-20251001",
};

// ── 模型清單 ──────────────────────────────────────────────

export const LLM_MODEL_LIST: LlmModelConfig[] = [
  // ── Groq（免費）──
  {
    // Preview 模型：Groq 可無預警下架，顯示名稱標明讓使用者知情
    id: "qwen/qwen3.8-27b",
    providerId: "groq",
    freeTier: "full",
    displayName: "Qwen3.8 27B (Preview)",
    badgeKey: "settings.modelBadge.balanced",
    speedTps: 500,
    inputCostPerMillion: 0.8,
    outputCostPerMillion: 4.0,
    freeQuotaRpd: 1_000,
    freeQuotaTpd: 200_000,
    isDefault: true,
  },
  {
    id: "openai/gpt-oss-120b",
    providerId: "groq",
    freeTier: "full",
    displayName: "GPT OSS 120B",
    badgeKey: "settings.modelBadge.stableCostly",
    speedTps: 500,
    inputCostPerMillion: 0.15,
    outputCostPerMillion: 0.6,
    freeQuotaRpd: 1_000,
    freeQuotaTpd: 200_000,
    isDefault: false,
  },
  {
    id: "openai/gpt-oss-20b",
    providerId: "groq",
    freeTier: "full",
    displayName: "GPT OSS 20B",
    badgeKey: "settings.modelBadge.fastCheap",
    speedTps: 1_000,
    inputCostPerMillion: 0.075,
    outputCostPerMillion: 0.3,
    freeQuotaRpd: 1_000,
    freeQuotaTpd: 200_000,
    isDefault: false,
  },
  // ── Google Gemini（免費額度依帳號而異，不在此顯示）──
  {
    id: "gemini-3.5-flash-lite",
    providerId: "gemini",
    freeTier: "full",
    displayName: "Gemini 3.5 Flash-Lite",
    badgeKey: "settings.modelBadge.fastCheap",
    speedTps: 0,
    inputCostPerMillion: 0.3,
    outputCostPerMillion: 2.5,
    freeQuotaRpd: 0,
    freeQuotaTpd: 0,
    isDefault: true,
  },
  {
    // freeTier 沿用 3.5-flash 的分類：3.5-flash 請求實際已被轉到這顆
    // 價格取官方公告 2027-01-01 起的 $1.50/$7.50（之前為 $0.75/$3.75）：
    // 出貨後多數時間落在漲價後，且費用上限寧可高估
    id: "gemini-3.6-flash",
    providerId: "gemini",
    freeTier: "limited",
    displayName: "Gemini 3.6 Flash",
    badgeKey: "settings.modelBadge.premium",
    speedTps: 0,
    inputCostPerMillion: 1.5,
    outputCostPerMillion: 7.5,
    freeQuotaRpd: 0,
    freeQuotaTpd: 0,
    isDefault: false,
  },
  // ── OpenAI（付費）──
  {
    id: "gpt-6-luna",
    providerId: "openai",
    freeTier: "none",
    displayName: "GPT-6 Luna",
    badgeKey: "settings.modelBadge.fastCheap",
    speedTps: 0,
    inputCostPerMillion: 0.1,
    outputCostPerMillion: 0.5,
    freeQuotaRpd: 0,
    freeQuotaTpd: 0,
    isDefault: true,
  },
  {
    id: "gpt-5.6-luna",
    providerId: "openai",
    freeTier: "none",
    displayName: "GPT-5.6 Luna",
    badgeKey: "settings.modelBadge.premium",
    speedTps: 0,
    inputCostPerMillion: 0.2,
    outputCostPerMillion: 1.2,
    freeQuotaRpd: 0,
    freeQuotaTpd: 0,
    isDefault: false,
  },
  // ── Anthropic（付費）──
  {
    id: "claude-haiku-5-5",
    providerId: "anthropic",
    freeTier: "none",
    displayName: "Claude Haiku 5.5",
    badgeKey: "settings.modelBadge.fastCheap",
    speedTps: 0,
    inputCostPerMillion: 0.1,
    outputCostPerMillion: 0.5,
    freeQuotaRpd: 0,
    freeQuotaTpd: 0,
    isDefault: true,
  },
  {
    id: "claude-haiku-4-5-20251001",
    providerId: "anthropic",
    freeTier: "none",
    displayName: "Claude Haiku 4.5",
    badgeKey: "settings.modelBadge.premium",
    speedTps: 0,
    inputCostPerMillion: 1.0,
    outputCostPerMillion: 5.0,
    freeQuotaRpd: 0,
    freeQuotaTpd: 0,
    isDefault: false,
  },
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
  // Fork：上一代 Opus／Sonnet 可以關閉思考，關閉時比 5.5 快（id 取自官方模型表，2026-12-09）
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

/** 清單外的 OpenRouter slug：價格未知，顯示 0 */
function customOpenRouterLlmConfig(id: OpenRouterModelId): LlmModelConfig {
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

export const WHISPER_MODEL_LIST: WhisperModelConfig[] = [
  {
    id: "whisper-large-v3",
    displayName: "Whisper Large V3",
    costPerHour: 0.111,
    freeQuotaRpd: 2_000,
    freeQuotaAudioSecondsPerDay: 28_800,
    isDefault: true,
  },
  {
    id: "whisper-large-v3-turbo",
    displayName: "Whisper Large V3 Turbo",
    costPerHour: 0.04,
    freeQuotaRpd: 2_000,
    freeQuotaAudioSecondsPerDay: 28_800,
    isDefault: false,
  },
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
  id: OpenRouterModelId | DeepgramModelId,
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
function customSttConfig(id: OpenRouterModelId | DeepgramModelId): WhisperModelConfig {
  return sttPreset(id, getApiModelName(id), 0);
}

// ── Lookup helpers ────────────────────────────────────────

export function findLlmModelConfig(id: string): LlmModelConfig | undefined {
  const known = LLM_MODEL_LIST.find((m) => m.id === id);
  if (known) return known;
  return isOpenRouterModelId(id) ? customOpenRouterLlmConfig(id) : undefined;
}

export function findWhisperModelConfig(
  id: string,
): WhisperModelConfig | undefined {
  const known = WHISPER_MODEL_LIST.find((m) => m.id === id);
  if (known) return known;
  if (isOpenRouterModelId(id) || isDeepgramModelId(id)) return customSttConfig(id);
  return undefined;
}

export function getWhisperModelListByProvider(
  sttProviderId: SttProviderId,
): WhisperModelConfig[] {
  // 服務由 id 前綴決定，上游的 Groq 項目不用改
  return WHISPER_MODEL_LIST.filter((m) => getSttProviderForModel(m.id) === sttProviderId);
}

export function getDefaultWhisperModelIdForProvider(
  sttProviderId: SttProviderId,
): WhisperModelId {
  const list = getWhisperModelListByProvider(sttProviderId);
  return list.find((m) => m.isDefault)?.id ?? list[0]?.id ?? DEFAULT_WHISPER_MODEL_ID;
}

export function getModelListByProvider(
  providerId: LlmProviderId,
): LlmModelConfig[] {
  return LLM_MODEL_LIST.filter((m) => m.providerId === providerId);
}

export function getDefaultModelIdForProvider(
  providerId: LlmProviderId,
): LlmModelId {
  const providerModelList = getModelListByProvider(providerId);
  const defaultModel = providerModelList.find((m) => m.isDefault);
  return defaultModel?.id ?? providerModelList[0]?.id ?? DEFAULT_LLM_MODEL_ID;
}

// 遷移鏈解析上限：防止 map 內互指造成無窮迴圈
const MAX_MIGRATION_HOPS = 5;

/**
 * 安全取得 LLM 模型 ID：若 savedId 不在 registry 則沿遷移表迴圈解析，
 * 解析失敗則 fallback 到預設。處理舊版升級（null）和模型下架的情境。
 *
 * 迴圈解析（而非單跳查找）是刻意的：歷次下架累積的舊 entry 可能指向
 * 「後來也被下架」的模型，單跳會回傳 registry 查不到的死值，且下游
 * provider 交叉驗證對 undefined config 短路、救不回來。此函式保證
 * 回傳值必存在於當前 registry。
 */
export function getEffectiveLlmModelId(savedId: string | null): LlmModelId {
  let candidate = savedId;
  for (let hop = 0; candidate && hop < MAX_MIGRATION_HOPS; hop += 1) {
    if (findLlmModelConfig(candidate)) return candidate as LlmModelId;
    const next: string | undefined = DECOMMISSIONED_MODEL_MAP[candidate];
    if (!next) break;
    candidate = next;
  }
  return DEFAULT_LLM_MODEL_ID;
}

/**
 * 安全取得 Whisper 模型 ID：若 savedId 不在 registry 則 fallback 到預設。
 */
export function getEffectiveWhisperModelId(
  savedId: string | null,
): WhisperModelId {
  if (savedId && findWhisperModelConfig(savedId))
    return savedId as WhisperModelId;
  return DEFAULT_WHISPER_MODEL_ID;
}
