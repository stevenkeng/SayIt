// Fork：Anthropic 的動態模型清單。內容來自 GET /v1/models（anthropicModelsApi.ts 抓取，設定檔保存一份），
// 新模型上線不用改程式。只能 import type：forkModels.ts 與 thinking.ts 都會載入這個檔案，避免循環。
import { shallowReactive, shallowRef } from "vue";
import type { LlmModelConfig } from "./modelRegistry";

export type AnthropicModelId = `claude-${string}`;

export interface AnthropicCatalogModel {
  id: AnthropicModelId;
  displayName: string;
  /** haiku／sonnet／opus／fable…；官方可能新增，也可能是 null */
  line: string | null;
  lifecycle: "active" | "deprecated" | "retired";
  retiresAt: string | null;
  /** 模型接受哪些 thinking 設定；null＝API 沒說 */
  thinking: { adaptive: boolean; disabled: boolean; betweenTools: boolean } | null;
}

export interface AnthropicCatalog {
  /** 毫秒時間戳 */
  fetchedAt: number;
  modelList: AnthropicCatalogModel[];
}

const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

const catalog = shallowRef<AnthropicCatalog | null>(null);
/** 拒絕過附加參數的模型：之後只送必要欄位（只記在記憶體，重開 App 再試一次） */
const plainRequestModelIds = shallowReactive(new Set<string>());

export function isAnthropicModelId(id: string): id is AnthropicModelId {
  return typeof id === "string" && id.startsWith("claude-");
}

export function getAnthropicCatalog(): AnthropicCatalog | null {
  return catalog.value;
}

export function setAnthropicCatalog(next: AnthropicCatalog | null) {
  catalog.value = next;
}

export function isAnthropicCatalogStale(now = Date.now()): boolean {
  return catalog.value === null || Math.abs(now - catalog.value.fetchedAt) >= STALE_AFTER_MS;
}

export function findAnthropicCatalogModel(id: string): AnthropicCatalogModel | undefined {
  return catalog.value?.modelList.find((model) => model.id === id);
}

export function markPlainRequestModel(id: string) {
  plainRequestModelIds.add(id);
}

export function needsPlainRequest(id: string): boolean {
  return plainRequestModelIds.has(id);
}

// ── 解析 ──────────────────────────────────────────────────

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function isSupported(value: unknown): boolean {
  return asRecord(value)?.supported === true;
}

function parseModel(value: unknown): AnthropicCatalogModel | null {
  const model = asRecord(value);
  if (!model || typeof model.id !== "string" || !isAnthropicModelId(model.id)) return null;
  const thinkingTypes = asRecord(asRecord(asRecord(model.capabilities)?.thinking)?.types);
  return {
    id: model.id,
    displayName: typeof model.display_name === "string" && model.display_name ? model.display_name : model.id,
    line: typeof model.line === "string" ? model.line : null,
    lifecycle: model.lifecycle === "deprecated" || model.lifecycle === "retired" ? model.lifecycle : "active",
    retiresAt: typeof model.retires_at === "string" ? model.retires_at : null,
    thinking: thinkingTypes && {
      adaptive: isSupported(thinkingTypes.adaptive),
      disabled: isSupported(thinkingTypes.disabled),
      betweenTools: isSupported(thinkingTypes.between_tools),
    },
  };
}

/** GET /v1/models 的回應 → 清單；沒有任何可用的模型就丟錯，不覆蓋原本的清單 */
export function parseAnthropicModelsResponse(json: unknown): AnthropicCatalogModel[] {
  const data = asRecord(json)?.data;
  const modelList = Array.isArray(data)
    ? data.map(parseModel).filter((model) => model !== null)
    : [];
  if (!modelList.some((model) => model.lifecycle === "active")) {
    throw new Error("Anthropic returned no usable models");
  }
  return modelList;
}

/** 設定檔裡的清單；格式不對當作沒有 */
export function restoreAnthropicCatalog(saved: unknown): AnthropicCatalog | null {
  const record = asRecord(saved);
  if (!record || typeof record.fetchedAt !== "number" || !Array.isArray(record.modelList)) return null;
  const modelList = (record.modelList as AnthropicCatalogModel[]).filter(
    (model) => asRecord(model) !== null && isAnthropicModelId(model.id) && typeof model.displayName === "string",
  );
  return modelList.length > 0 ? { fetchedAt: record.fetchedAt, modelList } : null;
}

/** 使用中的模型不在新清單上時留著、標成已停用：設定頁才能提醒，請求也不會被送到別的服務 */
export function keepSelectedModel(
  modelList: AnthropicCatalogModel[],
  selectedId: string,
): AnthropicCatalogModel[] {
  if (modelList.some((model) => model.id === selectedId)) return modelList;
  const previous = findAnthropicCatalogModel(selectedId);
  return previous ? [...modelList, { ...previous, lifecycle: "retired" }] : modelList;
}

// ── 轉成 App 的模型設定 ───────────────────────────────────

/**
 * 每百萬 token 的 [輸入, 輸出] 美元（platform.claude.com 的 Pricing 頁，2026-12-24）。
 * Models API 不提供價格：不在這裡、也不在內建清單的模型顯示「價格未知」。
 */
const PRICE_PER_MILLION: Record<string, [number, number]> = {
  "claude-fable-5-2": [8, 40],
  "claude-mythos-5-2": [8, 40],
  "claude-fable-5-1": [10, 50],
  "claude-mythos-5-1": [10, 50],
  "claude-fable-5": [10, 50],
  "claude-mythos-5": [10, 50],
  "claude-opus-5-6": [4, 20],
  "claude-opus-4-8": [5, 25],
  "claude-opus-4-7": [5, 25],
  "claude-opus-4-6": [5, 25],
  "claude-sonnet-5-6": [2, 10],
  "claude-sonnet-4-6": [3, 15],
};

export function anthropicModelConfig(id: string): LlmModelConfig | undefined {
  const model = findAnthropicCatalogModel(id);
  if (!model) return undefined;
  const [inputCostPerMillion, outputCostPerMillion] = PRICE_PER_MILLION[id] ?? [0, 0];
  return {
    id: model.id,
    providerId: "anthropic",
    freeTier: "none",
    displayName: model.displayName,
    badgeKey: model.line === "haiku" ? "settings.modelBadge.fastCheap" : "settings.modelBadge.premium",
    speedTps: 0,
    inputCostPerMillion,
    outputCostPerMillion,
    freeQuotaRpd: 0,
    freeQuotaTpd: 0,
    isDefault: false,
  };
}

/**
 * 內建清單 → 目前可用的清單（照官方順序，新的在前；價格與標籤優先用內建的）。
 * 還沒抓過清單就回傳內建清單。內建的預設模型停用後，改用最新的 Haiku 當預設。
 */
export function withAnthropicCatalog(presetList: LlmModelConfig[]): LlmModelConfig[] {
  const activeList = catalog.value?.modelList.filter((model) => model.lifecycle === "active") ?? [];
  if (activeList.length === 0) return presetList;
  const configList = activeList.flatMap(
    ({ id }) => presetList.find((preset) => preset.id === id) ?? anthropicModelConfig(id) ?? [],
  );
  if (configList.some((config) => config.isDefault)) return configList;
  const newestHaikuId = activeList.find((model) => model.line === "haiku")?.id;
  return configList.map((config) => (config.id === newestHaikuId ? { ...config, isDefault: true } : config));
}

/** 使用中的模型有沒有停用問題：retired＝已不在清單上；deprecated＝官方排定停用 */
export function getAnthropicModelNotice(
  id: string,
): { kind: "retired" } | { kind: "deprecated"; retiresAt: string | null } | null {
  if (!catalog.value || !isAnthropicModelId(id)) return null;
  const model = findAnthropicCatalogModel(id);
  if (!model || model.lifecycle === "retired") return { kind: "retired" };
  return model.lifecycle === "deprecated" ? { kind: "deprecated", retiresAt: model.retiresAt } : null;
}
