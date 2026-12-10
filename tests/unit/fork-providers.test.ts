import { describe, expect, it } from "vitest";
import {
  DEEPGRAM_MODEL_PREFIX,
  OPENROUTER_MODEL_PREFIX,
  findLlmModelConfig,
  findWhisperModelConfig,
  getApiModelName,
  getDeepgramLanguageCode,
  getDefaultWhisperModelIdForProvider,
  getEffectiveLlmModelId,
  getEffectiveWhisperModelId,
  getSttProviderForModel,
  getWhisperModelListByProvider,
  isDeepgramModelId,
  isOpenRouterModelId,
} from "../../src/lib/modelRegistry";
import {
  buildFetchParams,
  getProviderIdForModel,
  getProviderTimeout,
  parseProviderResponse,
  type LlmChatRequest,
} from "../../src/lib/llmProvider";
import { getClaudeThinkingRule, type RequestThinkingLevel } from "../../src/lib/thinking";

const KEY = "fake-key-for-tests";

function request(model: string, maxTokens = 2048): LlmChatRequest {
  return {
    model,
    messages: [
      { role: "system", content: "system" },
      { role: "user", content: "hello" },
    ],
    temperature: 0.1,
    maxTokens,
  };
}

function thinkingRequest(model: string, thinking: RequestThinkingLevel, maxTokens = 2048): LlmChatRequest {
  return { ...request(model, maxTokens), thinking };
}

function bodyOf(init: RequestInit): Record<string, unknown> {
  return JSON.parse(init.body as string);
}

describe("fork：模型 ID 前綴", () => {
  it("辨認 openrouter: 與 deepgram: 前綴，空的名稱不算", () => {
    expect(isOpenRouterModelId("openrouter:openai/whisper-large-v3")).toBe(true);
    expect(isOpenRouterModelId(OPENROUTER_MODEL_PREFIX)).toBe(false);
    expect(isOpenRouterModelId("whisper-large-v3")).toBe(false);
    expect(isDeepgramModelId("deepgram:nova-3")).toBe(true);
    expect(isDeepgramModelId(DEEPGRAM_MODEL_PREFIX)).toBe(false);
    expect(isOpenRouterModelId(undefined as unknown as string)).toBe(false);
  });

  it("送給服務的名稱去掉前綴", () => {
    expect(getApiModelName("openrouter:anthropic/claude-sonnet-5.5")).toBe("anthropic/claude-sonnet-5.5");
    expect(getApiModelName("deepgram:nova-3")).toBe("nova-3");
    expect(getApiModelName("claude-opus-5-5")).toBe("claude-opus-5-5");
  });

  it("語音轉錄服務跟著模型 ID 走", () => {
    expect(getSttProviderForModel("whisper-large-v3")).toBe("groq");
    expect(getSttProviderForModel("openrouter:openai/gpt-4o-transcribe")).toBe("openrouter");
    expect(getSttProviderForModel("deepgram:nova-3")).toBe("deepgram");
  });
});

describe("fork：模型清單", () => {
  it("每個語音轉錄服務都有恰好一個預設模型", () => {
    for (const provider of ["groq", "openrouter", "deepgram"] as const) {
      const list = getWhisperModelListByProvider(provider);
      expect(list.length, provider).toBeGreaterThan(0);
      expect(list.filter((m) => m.isDefault), provider).toHaveLength(1);
      expect(getSttProviderForModel(getDefaultWhisperModelIdForProvider(provider))).toBe(provider);
    }
    expect(getDefaultWhisperModelIdForProvider("deepgram")).toBe("deepgram:nova-3");
  });

  it("清單外的自訂 ID 也查得到設定，重開 App 後不會被換回預設", () => {
    const llm = findLlmModelConfig("openrouter:mistralai/some-new-model");
    expect(llm?.providerId).toBe("openrouter");
    expect(getEffectiveLlmModelId("openrouter:mistralai/some-new-model")).toBe("openrouter:mistralai/some-new-model");
    const stt = findWhisperModelConfig("deepgram:nova-4");
    expect(stt && getSttProviderForModel(stt.id)).toBe("deepgram");
    expect(getEffectiveWhisperModelId("deepgram:nova-4")).toBe("deepgram:nova-4");
    expect(getEffectiveWhisperModelId("openrouter:")).not.toBe("openrouter:");
  });

  it("直連 Anthropic 有 Sonnet 5.5 與 Opus 5.5", () => {
    expect(getProviderIdForModel("claude-sonnet-5-5")).toBe("anthropic");
    expect(getProviderIdForModel("claude-opus-5-5")).toBe("anthropic");
    expect(getProviderIdForModel("openrouter:anthropic/claude-opus-5.5")).toBe("openrouter");
  });
});

describe("fork：Deepgram 語言代碼", () => {
  it("自動偵測改用介面語言，繁簡分開，粵語用 zh-HK", () => {
    // 自動偵測不交給 Deepgram（會把國語判成日文、回傳空白），改用介面語言
    expect(getDeepgramLanguageCode("auto", "zh-TW")).toBe("zh-TW");
    expect(getDeepgramLanguageCode("auto", "en")).toBe("en");
    expect(getDeepgramLanguageCode("zh-TW", "en")).toBe("zh-TW");
    expect(getDeepgramLanguageCode("zh-CN", "zh-TW")).toBe("zh-CN");
    expect(getDeepgramLanguageCode("yue", "zh-TW")).toBe("zh-HK");
    expect(getDeepgramLanguageCode("en", "zh-TW")).toBe("en");
  });
});

describe("fork：Claude 思考規則", () => {
  it.each([
    ["claude-opus-5-5", "alwaysOn"],
    ["anthropic/claude-opus-5.5", "alwaysOn"],
    ["claude-sonnet-5-5", "betweenTools"],
    ["anthropic/claude-sonnet-5.5", "betweenTools"],
    ["claude-haiku-5-5", "alwaysOff"],
    ["anthropic/claude-haiku-5.5", "alwaysOff"],
    ["claude-opus-5", "optional"],
    ["claude-opus-5-20260723", "optional"],
    ["anthropic/claude-sonnet-5", "optional"],
    ["claude-haiku-4-5-20251001", null],
    ["google/gemini-3.5-flash-lite", null],
  ])("%s → %s", (model, rule) => {
    expect(getClaudeThinkingRule(model)).toBe(rule);
  });
});

describe("fork：Claude Sonnet／Opus 5.5 直連請求", () => {
  it("Opus 5.5 關不掉思考：關閉時用最低 effort、伺服器備援", () => {
    const { init } = buildFetchParams("anthropic", request("claude-opus-5-5"), KEY);
    const body = bodyOf(init);
    const headers = init.headers as Record<string, string>;
    expect(body.temperature).toBeUndefined();
    expect(body.thinking).toBeUndefined();
    expect(body.output_config).toEqual({ effort: "low" });
    expect(body.fallbacks).toBe("default");
    expect(headers["anthropic-beta"]).toBe("server-side-fallback-2026-07-01");
    expect(body.max_tokens).toBe(4096);
  });

  it("Opus 5.5 思考強度照設定", () => {
    const body = bodyOf(buildFetchParams("anthropic", thinkingRequest("claude-opus-5-5", "high"), KEY).init);
    expect(body.output_config).toEqual({ effort: "high" });
  });

  it("Sonnet 5.5 關閉：送 between_tools，不送 effort、沒有伺服器備援", () => {
    const { init } = buildFetchParams("anthropic", request("claude-sonnet-5-5"), KEY);
    const body = bodyOf(init);
    expect(body.temperature).toBeUndefined();
    expect(body.thinking).toEqual({ type: "between_tools" });
    expect(body.output_config).toBeUndefined();
    expect(body.fallbacks).toBeUndefined();
    expect((init.headers as Record<string, string>)["anthropic-beta"]).toBeUndefined();
    expect(body.max_tokens).toBe(2048);
  });

  it("Sonnet 5.5 開啟：effort 照設定、伺服器備援、max_tokens 至少 4096", () => {
    const { init } = buildFetchParams("anthropic", thinkingRequest("claude-sonnet-5-5", "medium"), KEY);
    const body = bodyOf(init);
    expect(body.thinking).toBeUndefined();
    expect(body.output_config).toEqual({ effort: "medium" });
    expect(body.fallbacks).toBe("default");
    expect((init.headers as Record<string, string>)["anthropic-beta"]).toBe("server-side-fallback-2026-07-01");
    expect(body.max_tokens).toBe(4096);
  });

  it("較大的 max_tokens 原樣保留", () => {
    const body = bodyOf(buildFetchParams("anthropic", request("claude-opus-5-5", 8192), KEY).init);
    expect(body.max_tokens).toBe(8192);
  });

  it.each(["claude-opus-5", "claude-sonnet-5"])("%s 關閉：disabled、effort high、不送 temperature", (model) => {
    const { init } = buildFetchParams("anthropic", request(model), KEY);
    const body = bodyOf(init);
    expect(body.temperature).toBeUndefined();
    expect(body.thinking).toEqual({ type: "disabled" });
    expect(body.output_config).toEqual({ effort: "high" });
    expect(body.fallbacks).toBeUndefined();
    expect((init.headers as Record<string, string>)["anthropic-beta"]).toBeUndefined();
    expect(body.max_tokens).toBe(2048);
  });

  it.each(["claude-opus-5", "claude-sonnet-5"])("%s 開啟：adaptive、effort 照設定、max_tokens 至少 4096", (model) => {
    const body = bodyOf(buildFetchParams("anthropic", thinkingRequest(model, "low"), KEY).init);
    expect(body.thinking).toEqual({ type: "adaptive" });
    expect(body.output_config).toEqual({ effort: "low" });
    expect(body.fallbacks).toBeUndefined();
    expect(body.max_tokens).toBe(4096);
  });

  it("Haiku 5.5 不看思考設定，一律關閉", () => {
    const body = bodyOf(buildFetchParams("anthropic", thinkingRequest("claude-haiku-5-5", "high"), KEY).init);
    expect(body.thinking).toEqual({ type: "disabled" });
    expect(body.output_config).toBeUndefined();
  });

  it("Haiku 5.5 維持上游行為：關閉思考、沒有 beta 標頭", () => {
    const { init } = buildFetchParams("anthropic", request("claude-haiku-5-5"), KEY);
    expect(bodyOf(init).thinking).toEqual({ type: "disabled" });
    expect((init.headers as Record<string, string>)["anthropic-beta"]).toBeUndefined();
    expect(bodyOf(init).max_tokens).toBe(2048);
  });

  it("只取 text 區塊；refusal 丟錯", () => {
    const result = parseProviderResponse("anthropic", {
      content: [{ type: "thinking", thinking: "" }, { type: "text", text: " 整理後 " }],
      stop_reason: "end_turn",
    });
    expect(result.text).toBe("整理後");
    expect(() => parseProviderResponse("anthropic", { content: [], stop_reason: "refusal" })).toThrow(/refus/);
  });

  it("會思考的模型等 60 秒，其他維持上游時限", () => {
    expect(getProviderTimeout("anthropic", "claude-opus-5-5")).toBe(60_000);
    expect(getProviderTimeout("openrouter", "openrouter:anthropic/claude-sonnet-5.5")).toBe(60_000);
    expect(getProviderTimeout("anthropic", "claude-haiku-5-5")).toBe(30_000);
    expect(getProviderTimeout("groq", "qwen/qwen3.8-27b")).toBe(15_000);
    expect(getProviderTimeout("groq")).toBe(15_000);
  });

  it("Anthropic 與 OpenRouter 開啟思考時等 60 秒；其他服務不看思考設定", () => {
    expect(getProviderTimeout("openrouter", "openrouter:google/gemini-3.5-flash-lite", "low")).toBe(60_000);
    expect(getProviderTimeout("openrouter", "openrouter:google/gemini-3.5-flash-lite", "minimal")).toBe(60_000);
    expect(getProviderTimeout("openrouter", "openrouter:google/gemini-3.5-flash-lite", "off")).toBe(30_000);
    expect(getProviderTimeout("groq", "qwen/qwen3.8-27b", "high")).toBe(15_000);
  });
});

describe("fork：OpenRouter 文字整理請求", () => {
  it("URL、Bearer 金鑰、模型名去掉前綴", () => {
    const { url, init } = buildFetchParams("openrouter", thinkingRequest("openrouter:google/gemini-3.5-flash-lite", "off"), KEY);
    expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
    const body = bodyOf(init);
    expect(body.model).toBe("google/gemini-3.5-flash-lite");
    expect(body.temperature).toBe(0.1);
    expect(body.reasoning).toEqual({ effort: "none" });
    expect(body.max_tokens).toBe(2048);
  });

  it("沒給思考強度的呼叫（學詞分析）不送 reasoning：強制思考的模型才不會回 400", () => {
    const body = bodyOf(buildFetchParams("openrouter", request("openrouter:google/gemini-3.5-flash-lite"), KEY).init);
    expect(body.reasoning).toBeUndefined();
    expect(body.temperature).toBe(0.1);
  });

  it("其他模型開啟思考：effort 照設定、不回推理文字、max_tokens 至少 4096", () => {
    const body = bodyOf(buildFetchParams("openrouter", thinkingRequest("openrouter:openai/gpt-6-sol", "medium"), KEY).init);
    expect(body.temperature).toBe(0.1);
    expect(body.reasoning).toEqual({ effort: "medium", exclude: true });
    expect(body.max_tokens).toBe(4096);
  });

  it("強制思考的模型重送時用 minimal", () => {
    const body = bodyOf(buildFetchParams("openrouter", thinkingRequest("openrouter:google/gemini-3.5-flash-lite", "minimal"), KEY).init);
    expect(body.reasoning).toEqual({ effort: "minimal", exclude: true });
  });

  it.each(["openrouter:anthropic/claude-opus-5", "openrouter:anthropic/claude-sonnet-5"])("%s：關閉送 enabled false，開啟照設定", (model) => {
    const off = bodyOf(buildFetchParams("openrouter", request(model), KEY).init);
    expect(off.temperature).toBeUndefined();
    expect(off.reasoning).toEqual({ enabled: false });
    expect(off.max_tokens).toBe(2048);
    const on = bodyOf(buildFetchParams("openrouter", thinkingRequest(model, "high"), KEY).init);
    expect(on.reasoning).toEqual({ effort: "high", exclude: true });
    expect(on.max_tokens).toBe(4096);
  });

  it("Sonnet 5.5 在 OpenRouter 上關不掉：關閉時用最低強度", () => {
    const body = bodyOf(buildFetchParams("openrouter", request("openrouter:anthropic/claude-sonnet-5.5"), KEY).init);
    expect(body.reasoning).toEqual({ effort: "low", exclude: true });
  });

  it("Claude Sonnet／Opus：不送 temperature、低強度思考、max_tokens 至少 4096", () => {
    const body = bodyOf(buildFetchParams("openrouter", request("openrouter:anthropic/claude-opus-5.5", 256), KEY).init);
    expect(body.temperature).toBeUndefined();
    expect(body.reasoning).toEqual({ effort: "low", exclude: true });
    expect(body.max_tokens).toBe(4096);
  });

  it("Claude Haiku：不送 temperature、關閉思考", () => {
    const body = bodyOf(buildFetchParams("openrouter", request("openrouter:anthropic/claude-haiku-5.5"), KEY).init);
    expect(body.temperature).toBeUndefined();
    expect(body.reasoning).toEqual({ enabled: false });
    expect(body.max_tokens).toBe(2048);
  });

  it("回應用 OpenAI 格式解析", () => {
    const result = parseProviderResponse("openrouter", {
      choices: [{ message: { content: "好的" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    });
    expect(result.text).toBe("好的");
    expect(result.usage?.totalTokens).toBe(5);
  });
});
