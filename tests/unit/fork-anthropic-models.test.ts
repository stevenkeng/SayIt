import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

const saved = vi.hoisted(() => new Map<string, unknown>());
const mockFetch = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/plugin-http", () => ({ fetch: mockFetch }));
vi.mock("@tauri-apps/plugin-store", () => ({
  load: vi.fn(async () => ({
    get: async (key: string) => saved.get(key),
    set: async (key: string, value: unknown) => void saved.set(key, value),
    delete: async (key: string) => void saved.delete(key),
    save: async () => undefined,
  })),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@tauri-apps/api/event", () => ({ emit: vi.fn().mockResolvedValue(undefined) }));

import {
  getAnthropicModelNotice,
  isAnthropicCatalogStale,
  keepSelectedModel,
  parseAnthropicModelsResponse,
  restoreAnthropicCatalog,
  setAnthropicCatalog,
} from "../../src/lib/anthropicCatalog";
import { enhanceText } from "../../src/lib/enhancer";
import { buildFetchParams, getProviderIdForModel, getProviderTimeout } from "../../src/lib/llmProvider";
import {
  findLlmModelConfig,
  getDefaultModelIdForProvider,
  getEffectiveLlmModelId,
  getModelListByProvider,
} from "../../src/lib/modelRegistry";
import { getClaudeThinkingRule } from "../../src/lib/thinking";
import { useSettingsStore } from "../../src/stores/useSettingsStore";

const KEY = "fake-key-for-tests";

/** 照官方文件的回應格式；types 是模型接受的 thinking 設定 */
function apiModel(id: string, line: string | null, types: string[], extra: Record<string, unknown> = {}) {
  const support = (name: string) => ({ supported: types.includes(name) });
  return {
    type: "model",
    id,
    display_name: `Name of ${id}`,
    line,
    lifecycle: "active",
    retires_at: null,
    capabilities: {
      thinking: {
        supported: true,
        types: {
          adaptive: support("adaptive"),
          between_tools: support("between_tools"),
          disabled: support("disabled"),
          enabled: support("enabled"),
        },
      },
    },
    ...extra,
  };
}

const RESPONSE = {
  data: [
    apiModel("claude-opus-9", "opus", ["adaptive"]),
    apiModel("claude-sonnet-5-6", "sonnet", ["adaptive"]),
    apiModel("claude-sonnet-5-5", "sonnet", ["adaptive", "between_tools"]),
    apiModel("claude-haiku-5-5", "haiku", ["adaptive", "disabled"]),
    apiModel("claude-opus-4-8", "opus", ["adaptive", "disabled"]),
    apiModel("claude-haiku-4-5-20251001", "haiku", ["disabled", "enabled"]),
    apiModel("claude-opus-4-5-20251101", "opus", ["disabled", "enabled"], {
      lifecycle: "deprecated",
      retires_at: "2027-01-22T00:00:00Z",
    }),
  ],
  has_more: false,
};

function useCatalog(response: unknown = RESPONSE) {
  setAnthropicCatalog({ fetchedAt: Date.now(), modelList: parseAnthropicModelsResponse(response) });
}

function bodyFor(model: string, thinking: "off" | "high" = "off") {
  const { init } = buildFetchParams(
    "anthropic",
    { model, messages: [{ role: "user", content: "hi" }], temperature: 0.1, maxTokens: 256, thinking },
    KEY,
  );
  return JSON.parse(init.body as string);
}

const okJson = (json: unknown) => ({ ok: true, status: 200, statusText: "OK", json: async () => json });
const badRequest = (message: string) => ({
  ok: false,
  status: 400,
  statusText: "Bad Request",
  text: async () => JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }),
});

beforeEach(() => {
  mockFetch.mockReset();
  saved.clear();
  setActivePinia(createPinia());
});
afterEach(() => setAnthropicCatalog(null));

describe("fork：Anthropic 動態模型清單", () => {
  it("沒抓過清單時用內建清單", () => {
    expect(getModelListByProvider("anthropic").map((m) => m.id)).toContain("claude-haiku-5-5");
    expect(findLlmModelConfig("claude-opus-9")).toBeUndefined();
  });

  it("程式沒寫過的新模型會出現、重開 App 後仍是選擇的模型；即將停用的不列", () => {
    useCatalog();
    expect(getModelListByProvider("anthropic").map((m) => m.id)).toEqual([
      "claude-opus-9",
      "claude-sonnet-5-6",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
      "claude-opus-4-8",
      "claude-haiku-4-5-20251001",
    ]);
    expect(getEffectiveLlmModelId("claude-opus-9")).toBe("claude-opus-9");
    expect(findLlmModelConfig("claude-opus-9")).toMatchObject({
      providerId: "anthropic",
      displayName: "Name of claude-opus-9",
      outputCostPerMillion: 0,
    });
    expect(findLlmModelConfig("claude-sonnet-5-6")?.outputCostPerMillion).toBe(10);
    expect(getModelListByProvider("groq").every((m) => m.providerId === "groq")).toBe(true);
  });

  it("預設維持 Haiku 5.5；它停用後改用最新的 Haiku，不會跳到最貴的模型", () => {
    useCatalog();
    expect(getDefaultModelIdForProvider("anthropic")).toBe("claude-haiku-5-5");
    useCatalog({ data: [apiModel("claude-opus-9", "opus", ["adaptive"]), apiModel("claude-haiku-6", "haiku", ["adaptive"])] });
    expect(getDefaultModelIdForProvider("anthropic")).toBe("claude-haiku-6");
  });

  it("壞掉的回應丟錯；壞掉的快取當作沒有", () => {
    expect(() => parseAnthropicModelsResponse({ data: [] })).toThrow();
    expect(() => parseAnthropicModelsResponse(null)).toThrow();
    expect(parseAnthropicModelsResponse({ data: [{ id: 3 }, { id: "claude-x" }] })).toEqual([
      { id: "claude-x", displayName: "claude-x", line: null, lifecycle: "active", retiresAt: null, thinking: null },
    ]);
    expect(restoreAnthropicCatalog(undefined)).toBeNull();
    expect(restoreAnthropicCatalog({ fetchedAt: 1, modelList: [null, { id: 3 }] })).toBeNull();
  });

  it("使用中的模型被停用：留著並提醒，請求不會落到 Groq", () => {
    useCatalog();
    expect(getAnthropicModelNotice("claude-opus-9")).toBeNull();
    expect(getAnthropicModelNotice("claude-opus-4-5-20251101")).toEqual({
      kind: "deprecated",
      retiresAt: "2027-01-22T00:00:00Z",
    });
    expect(getAnthropicModelNotice("claude-opus-5")).toEqual({ kind: "retired" });
    expect(getAnthropicModelNotice("qwen/qwen3.8-27b")).toBeNull();

    const nextList = parseAnthropicModelsResponse({ data: [apiModel("claude-haiku-6", "haiku", ["adaptive"])] });
    setAnthropicCatalog({ fetchedAt: Date.now(), modelList: keepSelectedModel(nextList, "claude-opus-9") });
    expect(getAnthropicModelNotice("claude-opus-9")).toEqual({ kind: "retired" });
    expect(getModelListByProvider("anthropic").map((m) => m.id)).toEqual(["claude-haiku-6"]);
    expect(getProviderIdForModel("claude-opus-9")).toBe("anthropic");
    expect(getProviderIdForModel("claude-never-listed")).toBe("anthropic");
  });

  it("超過 24 小時才算舊", () => {
    useCatalog();
    expect(isAnthropicCatalogStale()).toBe(false);
    expect(isAnthropicCatalogStale(Date.now() + 25 * 60 * 60 * 1000)).toBe(true);
  });
});

describe("fork：請求參數照模型的能力", () => {
  it.each([
    ["claude-opus-9", "alwaysOn"],
    ["claude-sonnet-5-6", "alwaysOn"],
    ["claude-sonnet-5-5", "betweenTools"],
    ["claude-haiku-5-5", "alwaysOff"],
    ["claude-opus-4-8", "optional"],
    ["claude-haiku-4-5-20251001", null],
    ["anthropic/claude-sonnet-5.6", "alwaysOn"],
  ])("清單：%s → %s", (model, rule) => {
    useCatalog();
    expect(getClaudeThinkingRule(model)).toBe(rule);
  });

  it.each([
    ["claude-sonnet-5-6", "alwaysOn"],
    ["claude-opus-5-6", "alwaysOn"],
    ["claude-fable-5-2", "alwaysOn"],
    ["anthropic/claude-sonnet-4.6", null],
  ])("沒有清單時看名稱：%s → %s", (model, rule) => {
    expect(getClaudeThinkingRule(model)).toBe(rule);
  });

  it("不能關思考的新模型：不送 disabled 與 temperature，等 60 秒", () => {
    useCatalog();
    const body = bodyFor("claude-opus-9");
    expect(body.thinking).toBeUndefined();
    expect(body.temperature).toBeUndefined();
    expect(body.output_config).toEqual({ effort: "low" });
    expect(body.max_tokens).toBe(4096);
    expect(getProviderTimeout("anthropic", "claude-opus-9")).toBe(60_000);
    expect(getProviderTimeout("anthropic", "claude-fable-5-2")).toBe(60_000);
  });

  it("新模型拒絕附加參數：只送必要欄位重試一次，之後直接用精簡請求", async () => {
    mockFetch
      .mockResolvedValueOnce(badRequest("output_config.effort: not supported on this model"))
      .mockResolvedValue(okJson({ content: [{ type: "text", text: "好的" }], stop_reason: "end_turn" }));
    const options = { modelId: "claude-rejects-effort-1", systemPrompt: "s" };
    expect((await enhanceText("測試", KEY, options)).text).toBe("好的");
    expect(mockFetch).toHaveBeenCalledTimes(2);
    const retried = JSON.parse(mockFetch.mock.calls[1][1].body);
    expect(Object.keys(retried).sort()).toEqual(["max_tokens", "messages", "model", "system"]);
    await enhanceText("測試", KEY, options);
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it("餘額不足也是 400，不重試", async () => {
    mockFetch.mockResolvedValue(badRequest("Your credit balance is too low to access the Anthropic API."));
    await expect(enhanceText("測試", KEY, { modelId: "claude-opus-5-5" })).rejects.toThrow("400");
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe("fork：設定 store 更新清單", () => {
  async function storeWithKey() {
    saved.set("anthropicApiKey", KEY);
    saved.set("llmProviderId", "anthropic");
    const store = useSettingsStore();
    await store.loadSettings();
    return store;
  }

  it("抓取後存檔；24 小時內不重抓，按更新就重抓", async () => {
    mockFetch.mockResolvedValue(okJson(RESPONSE));
    const store = await storeWithKey();
    await store.refreshAnthropicModels();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe("https://api.anthropic.com/v1/models?limit=1000");
    expect(init.headers["x-api-key"]).toBe(KEY);
    await store.refreshAnthropicModels();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    await store.refreshAnthropicModels(true);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(saved.get("anthropicModelCatalog"))).not.toContain(KEY);
  });

  it("選了新模型，重開後（新視窗也是）仍是它", async () => {
    mockFetch.mockResolvedValue(okJson(RESPONSE));
    const store = await storeWithKey();
    await store.refreshAnthropicModels();
    await store.saveLlmModel("claude-opus-9");

    setAnthropicCatalog(null);
    setActivePinia(createPinia());
    const reopened = useSettingsStore();
    await reopened.loadSettings();
    expect(reopened.selectedLlmModelId).toBe("claude-opus-9");
    expect(reopened.llmThinkingSupport).toBe("fixedOn");

    setAnthropicCatalog(null);
    await reopened.refreshCrossWindowSettings();
    expect(reopened.selectedLlmModelId).toBe("claude-opus-9");
  });

  it("失敗時丟錯、保留原本的清單；沒有金鑰就不連線", async () => {
    const withoutKey = useSettingsStore();
    await withoutKey.refreshAnthropicModels(true);
    expect(mockFetch).not.toHaveBeenCalled();

    setActivePinia(createPinia());
    const store = await storeWithKey();
    useCatalog();
    mockFetch.mockResolvedValue({ ok: false, status: 401 });
    await expect(store.refreshAnthropicModels(true)).rejects.toThrow("401");
    expect(store.isRefreshingAnthropicModels).toBe(false);
    expect(getModelListByProvider("anthropic")[0].id).toBe("claude-opus-9");
  });
});
