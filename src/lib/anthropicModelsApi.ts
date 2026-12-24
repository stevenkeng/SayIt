// Fork：向 Anthropic 要目前可用的模型（免費端點，不耗 token）
import { fetch } from "@tauri-apps/plugin-http";
import { parseAnthropicModelsResponse, type AnthropicCatalogModel } from "./anthropicCatalog";

// 上限 1000 個一頁，不需要分頁；沒指定 lifecycle 時包含 active 與 deprecated
const MODELS_URL = "https://api.anthropic.com/v1/models?limit=1000";
const TIMEOUT_MS = 15_000;

export async function fetchAnthropicModels(apiKey: string): Promise<AnthropicCatalogModel[]> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(MODELS_URL, {
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        // 原因同 llmProvider.ts：tauri-plugin-http 會附上 Origin 標頭
        "anthropic-dangerous-direct-browser-access": "true",
      },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`Anthropic models API error: ${response.status}`);
    return parseAnthropicModelsResponse(await response.json());
  } finally {
    clearTimeout(timeoutId);
  }
}
