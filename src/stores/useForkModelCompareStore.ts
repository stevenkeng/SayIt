// Fork：歷史紀錄「比較模型」。用選取的紀錄跑多個語音模型或潤稿模型，結果只放記憶體，不改紀錄；
// 使用者按「使用這個」才寫回（useHistoryStore.applyComparedText）。
import { defineStore } from "pinia";
import { computed, ref } from "vue";
import { invoke } from "@tauri-apps/api/core";
import type { TranscriptionRecord } from "../types/transcription";
import type { TranscriptionResult } from "../types/audio";
import {
  LLM_MODEL_LIST,
  WHISPER_MODEL_LIST,
  findLlmModelConfig,
  getModelListByProvider,
  findWhisperModelConfig,
  getSttProviderForModel,
  isDeepgramModelId,
  isOpenRouterModelId,
  getApiModelName,
  type ApiKeyProviderId,
  type LlmModelId,
  type WhisperModelId,
} from "../lib/modelRegistry";
import { getProviderIdForModel } from "../lib/llmProvider";
import { getClaudeThinkingRule, isThinkingUnavoidable } from "../lib/thinking";
import { enhanceWithAnomalyGuard } from "../lib/enhancer";
import { applyTranscriptTextTransforms } from "../lib/transcriptTextTransforms";
import { detectHallucination } from "../lib/hallucinationDetector";
import {
  extractErrorMessage,
  getEnhancementErrorMessage,
  getTranscriptionErrorMessage,
} from "../lib/errorUtils";
import {
  COMPARE_CONCURRENCY,
  MAX_COMPARE_CLIPS,
  MAX_COMPARE_MODELS,
  buildCompareCards,
  cellKey,
  countRejects,
  estimateCompare,
  letterFor,
  shuffled,
  type CompareCard,
  type CompareCell,
  type CompareEstimate,
  type CompareWarning,
} from "../lib/forkModelCompare";
import { getEffectiveTranscriptLocale, useHistoryStore } from "./useHistoryStore";
import { useSettingsStore } from "./useSettingsStore";
import { useVocabularyStore } from "./useVocabularyStore";

/** stt＝語音模型（重新轉錄錄音檔）；cleanup＝潤稿模型（重新整理目前的原文） */
export type CompareKind = "stt" | "cleanup";

// stt 的 key 沿用第一版的名稱，留住使用者已加的模型
const SAVED_MODELS_KEY: Record<CompareKind, string> = {
  stt: "fork.sttCompare.models",
  cleanup: "fork.cleanupCompare.models",
};
const SAVED_CUSTOM_MODELS_KEY: Record<CompareKind, string> = {
  stt: "fork.sttCompare.customModels",
  cleanup: "fork.cleanupCompare.customModels",
};

export interface CompareClip {
  id: string;
  /** 套用時用：紀錄清單重新載入後，這筆可能已不在 historyStore 載入的頁面裡 */
  record: TranscriptionRecord;
  timestamp: number;
  durationMs: number;
  audioFilePath: string | null;
  savedRawText: string;
  /** 原本有 AI 整理結果：套用新原文後自動重新整理 */
  hadCleanup: boolean;
}

export type CompareModelPrice =
  | { perHour: number }
  | { inputPerMillion: number; outputPerMillion: number };

export interface CompareModelOption {
  id: string;
  displayName: string;
  /** null＝價格未知 */
  price: CompareModelPrice | null;
  hasKey: boolean;
  isCurrent: boolean;
  isCustom: boolean;
}

export interface CompareSkipCount {
  /** 語音：沒有錄音檔；潤稿：沒有原文；兩者都略過編輯模式 */
  unusable: number;
  overLimit: number;
}

const SERVICE_LABEL: Record<ApiKeyProviderId, string> = {
  groq: "Groq",
  openai: "OpenAI",
  anthropic: "Anthropic",
  gemini: "Gemini",
  openrouter: "OpenRouter",
  deepgram: "Deepgram",
};

function providerFor(kind: CompareKind, modelId: string): ApiKeyProviderId {
  return kind === "stt" ? getSttProviderForModel(modelId) : getProviderIdForModel(modelId);
}

/** 名稱加上服務：Groq 和 OpenRouter 都有「Whisper Large V3」 */
function displayNameFor(kind: CompareKind, modelId: string): string {
  const config = kind === "stt" ? findWhisperModelConfig(modelId) : findLlmModelConfig(modelId);
  return `${config?.displayName ?? modelId} (${SERVICE_LABEL[providerFor(kind, modelId)]})`;
}

function priceFor(kind: CompareKind, modelId: string): CompareModelPrice | null {
  if (kind === "stt") {
    const perHour = findWhisperModelConfig(modelId)?.costPerHour ?? 0;
    return perHour > 0 ? { perHour } : null;
  }
  const config = findLlmModelConfig(modelId);
  if (!config || config.outputCostPerMillion <= 0) return null;
  return { inputPerMillion: config.inputCostPerMillion, outputPerMillion: config.outputCostPerMillion };
}

function readSavedList(key: string): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
  } catch {
    return [];
  }
}

/** 一次執行；stop() 只停自己這次，舊的請求晚回來也寫不進新的結果 */
interface CompareRun {
  stopped: boolean;
  whisperTermList: Promise<string[]> | null;
  aiTermListByClip: Map<string, Promise<string[]>>;
}

interface CellResult {
  text: string;
  durationMs: number;
  warning?: CompareWarning;
}

export const useForkModelCompareStore = defineStore("forkModelCompare", () => {
  const settingsStore = useSettingsStore();
  const historyStore = useHistoryStore();
  const vocabularyStore = useVocabularyStore();

  const kind = ref<CompareKind>("stt");
  const clipList = ref<CompareClip[]>([]);
  const modelIdList = ref<string[]>([]);
  const cells = ref<Record<string, CompareCell>>({});
  /** 盲測時每段的模型順序；不是盲測就是空的 */
  const blindOrderByClip = ref<Record<string, string[]>>({});
  /** 每段被標成「不好」的模型 */
  const rejectedByClip = ref<Record<string, string[]>>({});
  const appliedModelByClip = ref<Record<string, string>>({});
  const applyErrorByClip = ref<Record<string, string>>({});
  const isRevealed = ref(false);
  const isRunning = ref(false);
  const isApplying = ref(false);
  const customModelIdList = ref<Record<CompareKind, string[]>>({
    stt: readSavedList(SAVED_CUSTOM_MODELS_KEY.stt),
    cleanup: readSavedList(SAVED_CUSTOM_MODELS_KEY.cleanup),
  });
  let activeRun: CompareRun | null = null;

  // ── 選模型 ──

  function currentModelId(forKind: CompareKind): string {
    return forKind === "stt" ? settingsStore.selectedWhisperModelId : settingsStore.selectedLlmModelId;
  }

  function hasKeyFor(provider: ApiKeyProviderId): boolean {
    switch (provider) {
      case "groq":
        return settingsStore.hasGroqApiKey;
      case "openai":
        return settingsStore.openaiApiKey !== "";
      case "anthropic":
        return settingsStore.anthropicApiKey !== "";
      case "gemini":
        return settingsStore.geminiApiKey !== "";
      case "openrouter":
        return settingsStore.openrouterApiKey !== "";
      case "deepgram":
        return settingsStore.deepgramApiKey !== "";
    }
  }

  function modelOptionsFor(forKind: CompareKind): CompareModelOption[] {
    const presetIdList: string[] = forKind === "stt"
      ? WHISPER_MODEL_LIST.map((model) => model.id)
      : [
          ...LLM_MODEL_LIST.filter((model) => model.providerId !== "anthropic"),
          ...getModelListByProvider("anthropic"),
        ].map((model) => model.id);
    const current = currentModelId(forKind);
    const idList = [...presetIdList, ...customModelIdList.value[forKind]];
    if (!idList.includes(current)) idList.unshift(current);
    return [...new Set(idList)].map((id) => ({
      id,
      displayName: displayNameFor(forKind, id),
      price: priceFor(forKind, id),
      hasKey: hasKeyFor(providerFor(forKind, id)),
      isCurrent: id === current,
      isCustom: !presetIdList.includes(id),
    }));
  }

  /** 上次選的模型（還在清單上、有金鑰的）；第一次用就預選目前的模型 */
  function initialModelSelection(forKind: CompareKind): string[] {
    const usable = new Set(modelOptionsFor(forKind).filter((option) => option.hasKey).map((option) => option.id));
    const restored = readSavedList(SAVED_MODELS_KEY[forKind]).filter((id) => usable.has(id));
    if (restored.length > 0) return restored;
    return usable.has(currentModelId(forKind)) ? [currentModelId(forKind)] : [];
  }

  /** 加入清單外的模型 ID；語音可用 openrouter: 或 deepgram:，潤稿只能用 openrouter:。格式不對回傳 false */
  function addCustomModel(forKind: CompareKind, modelId: string): boolean {
    const isValid = isOpenRouterModelId(modelId) || (forKind === "stt" && isDeepgramModelId(modelId));
    if (!isValid) return false;
    if (!customModelIdList.value[forKind].includes(modelId)) {
      saveCustomModels(forKind, [...customModelIdList.value[forKind], modelId]);
    }
    return true;
  }

  function removeCustomModel(forKind: CompareKind, modelId: string) {
    saveCustomModels(forKind, customModelIdList.value[forKind].filter((id) => id !== modelId));
  }

  function saveCustomModels(forKind: CompareKind, idList: string[]) {
    customModelIdList.value = { ...customModelIdList.value, [forKind]: idList };
    localStorage.setItem(SAVED_CUSTOM_MODELS_KEY[forKind], JSON.stringify(idList));
  }

  // ── 選紀錄 ──

  function prepareClips(
    forKind: CompareKind,
    recordList: TranscriptionRecord[],
  ): { clipList: CompareClip[]; skip: CompareSkipCount } {
    const skip: CompareSkipCount = { unusable: 0, overLimit: 0 };
    const usable: CompareClip[] = [];
    for (const record of recordList) {
      const hasInput = forKind === "stt" ? !!record.audioFilePath : record.rawText.trim() !== "";
      if (record.isEditMode || !hasInput) {
        skip.unusable += 1;
      } else if (usable.length >= MAX_COMPARE_CLIPS) {
        skip.overLimit += 1;
      } else {
        usable.push({
          id: record.id,
          record,
          timestamp: record.timestamp,
          durationMs: record.recordingDurationMs,
          audioFilePath: record.audioFilePath,
          savedRawText: record.rawText,
          hadCleanup: record.wasEnhanced && !!record.processedText,
        });
      }
    }
    // 由舊到新，和講話的順序一樣
    usable.sort((a, b) => a.timestamp - b.timestamp);
    return { clipList: usable, skip };
  }

  /** 會思考的整理模型：思考 token 也照輸出計費，字數估不出來 */
  function willThink(modelId: string): boolean {
    const provider = getProviderIdForModel(modelId);
    if (provider !== "anthropic" && provider !== "openrouter") return false;
    if (isThinkingUnavoidable(modelId, provider === "openrouter")) return true;
    return getClaudeThinkingRule(getApiModelName(modelId)) !== "alwaysOff" && settingsStore.llmThinkingLevel !== "off";
  }

  /** 潤稿的 token 用字數估計（中文約一字一 token）：輸入＝提示詞＋原文，輸出＝原文長度；會思考的模型算價格未知 */
  function estimate(forKind: CompareKind, clips: CompareClip[], models: string[]): CompareEstimate {
    return estimateCompare(clips.length, models, (modelId) => {
      const price = priceFor(forKind, modelId);
      if (!price || (forKind === "cleanup" && willThink(modelId))) return null;
      if ("perHour" in price) {
        const hours = clips.reduce((sum, clip) => sum + Math.max(0, clip.durationMs), 0) / 3_600_000;
        return price.perHour * hours;
      }
      const promptLength = settingsStore.getAiPrompt().length;
      return clips.reduce((sum, clip) => {
        const textLength = clip.savedRawText.length;
        return sum + ((promptLength + textLength) * price.inputPerMillion + textLength * price.outputPerMillion) / 1_000_000;
      }, 0);
    });
  }

  // ── 執行 ──

  function setCell(clipId: string, modelId: string, cell: CompareCell) {
    cells.value = { ...cells.value, [cellKey(clipId, modelId)]: cell };
  }

  function cellOf(clipId: string, modelId: string): CompareCell {
    return cells.value[cellKey(clipId, modelId)] ?? { status: "queued" };
  }

  async function transcribe(run: CompareRun, clip: CompareClip, modelId: string): Promise<CellResult> {
    const apiKey = await settingsStore.readApiKeyForRequest(getSttProviderForModel(modelId));
    if (!apiKey) throw new Error("API_KEY_MISSING");
    run.whisperTermList ??= vocabularyStore.getWhisperTermList(settingsStore.isSmartDictionaryEnabled);
    const termList = await run.whisperTermList;
    const result = await invoke<TranscriptionResult>("retranscribe_from_file", {
      filePath: clip.audioFilePath,
      apiKey,
      vocabularyTermList: termList.length > 0 ? termList : null,
      modelId,
      language: settingsStore.getWhisperLanguageCode(modelId),
    });
    historyStore.recordWhisperUsage(clip.id, clip.durationMs, modelId);

    const text = applyTranscriptTextTransforms(result.rawText ?? "", getEffectiveTranscriptLocale(settingsStore)).trim();
    const hallucination = detectHallucination({
      rawText: text,
      recordingDurationMs: clip.durationMs > 0 ? clip.durationMs : Number.MAX_SAFE_INTEGER,
      peakEnergyLevel: result.peakEnergyLevel,
      rmsEnergyLevel: result.rmsEnergyLevel,
      noSpeechProbability: result.noSpeechProbability,
    });
    return {
      text,
      durationMs: Math.round(result.transcriptionDurationMs),
      warning: text === "" ? "empty" : hallucination.isHallucination ? "hallucination" : undefined,
    };
  }

  /** 和歷史紀錄「重新整理」相同的提示詞、詞彙與守衛，只是換模型 */
  async function cleanUp(run: CompareRun, clip: CompareClip, modelId: string): Promise<CellResult> {
    if (!run.aiTermListByClip.has(clip.id)) {
      run.aiTermListByClip.set(clip.id, vocabularyStore.getAiTermList(clip.savedRawText));
    }
    const termList = await run.aiTermListByClip.get(clip.id)!;
    const startTime = performance.now();
    const result = await enhanceWithAnomalyGuard(
      clip.savedRawText,
      () => settingsStore.readApiKeyForRequest(getProviderIdForModel(modelId)),
      {
        systemPrompt: settingsStore.getAiPrompt(),
        thinking: settingsStore.llmThinkingLevel,
        vocabularyTermList: termList.length > 0 ? termList : undefined,
        modelId,
        transcriptLocale: getEffectiveTranscriptLocale(settingsStore),
        promptLocale: settingsStore.getAiPromptLocale(),
        isRevisedBuiltinPrompt: settingsStore.promptMode === "minimal",
      },
    );
    historyStore.recordChatUsage(clip.id, result.usage, modelId);
    const durationMs = Math.round(performance.now() - startTime);
    // 空回應與長度爆炸時，text 是退回的原文，不是這個模型的結果
    if (result.wasEmptyResponse) return { text: "", durationMs, warning: "empty" };
    if (result.wasAnomalous) return { text: "", durationMs, warning: "changedMeaning" };
    return { text: result.text.trim(), durationMs, warning: result.wasDrift ? "changedMeaning" : undefined };
  }

  function cleanupErrorMessage(err: unknown): string {
    // enhancer 沒有金鑰時丟這段文字（同 useHistoryStore 的重新整理）
    if (extractErrorMessage(err) === "API Key not configured") {
      return getTranscriptionErrorMessage(new Error("API_KEY_MISSING"));
    }
    return getEnhancementErrorMessage(err);
  }

  async function runCell(run: CompareRun, clip: CompareClip, modelId: string): Promise<void> {
    const runKind = kind.value;
    setCell(clip.id, modelId, { status: "running" });
    let cell: CompareCell;
    try {
      const result = runKind === "stt" ? await transcribe(run, clip, modelId) : await cleanUp(run, clip, modelId);
      cell = { status: "done", ...result };
    } catch (err) {
      cell = {
        status: "failed",
        errorMessage: runKind === "stt" ? getTranscriptionErrorMessage(err) : cleanupErrorMessage(err),
        errorDetail: extractErrorMessage(err).slice(0, 300),
      };
    }
    if (activeRun === run) setCell(clip.id, modelId, cell);
  }

  async function runQueue(jobList: { clip: CompareClip; modelId: string }[]) {
    const run: CompareRun = { stopped: false, whisperTermList: null, aiTermListByClip: new Map() };
    activeRun = run;
    isRunning.value = true;
    let next = 0;
    const worker = async () => {
      while (next < jobList.length && !run.stopped) {
        const job = jobList[next];
        next += 1;
        await runCell(run, job.clip, job.modelId);
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(COMPARE_CONCURRENCY, jobList.length) }, worker));
    } finally {
      if (activeRun === run) isRunning.value = false;
    }
  }

  /** 兩個以上的模型就盲測：先用 A、B、C 代替名稱，按「顯示模型名稱」才揭曉 */
  async function start(forKind: CompareKind, clips: CompareClip[], models: string[]) {
    const limitedModels = models.slice(0, MAX_COMPARE_MODELS);
    const isBlindRun = limitedModels.length >= 2;
    clearResults();
    kind.value = forKind;
    clipList.value = clips;
    modelIdList.value = limitedModels;
    blindOrderByClip.value = isBlindRun
      ? Object.fromEntries(clips.map((clip) => [clip.id, shuffled(limitedModels)]))
      : {};
    isRevealed.value = !isBlindRun;
    localStorage.setItem(SAVED_MODELS_KEY[forKind], JSON.stringify(limitedModels));
    // 一段的所有模型排在一起，結果由上而下依序出現
    const jobList = clips.flatMap((clip) => limitedModels.map((modelId) => ({ clip, modelId })));
    await runQueue(jobList);
  }

  function stop() {
    if (activeRun) activeRun.stopped = true;
  }

  async function retryCell(clipId: string, modelId: string) {
    const clip = clipList.value.find((item) => item.id === clipId);
    if (!clip || isRunning.value) return;
    await runQueue([{ clip, modelId }]);
  }

  // ── 顯示與標記 ──

  const isBlind = computed(() => !isRevealed.value);

  function orderFor(clipId: string): string[] {
    return blindOrderByClip.value[clipId] ?? modelIdList.value;
  }

  /** 每段的卡片；模板與總表都讀這份，一個結果回來只算一次 */
  const cardListByClip = computed<Record<string, CompareCard[]>>(() =>
    Object.fromEntries(
      clipList.value.map((clip) => [clip.id, buildCompareCards(orderFor(clip.id), (modelId) => cellOf(clip.id, modelId))]),
    ),
  );

  /** 卡片標題：盲測時是 A、B（相同結果合併成「A · C」），揭曉後是模型名稱 */
  function cardLabel(clipId: string, card: CompareCard): string {
    if (isBlind.value) {
      return card.modelIdList.map((id) => letterFor(orderFor(clipId).indexOf(id))).join(" · ");
    }
    return card.modelIdList.map((id) => displayNameFor(kind.value, id)).join(" · ");
  }

  /** 卡上任一個模型被標過就算：結果相同的模型晚到、併進同一張卡時，標記不會消失 */
  function isRejected(clipId: string, card: CompareCard): boolean {
    const rejectedList = rejectedByClip.value[clipId] ?? [];
    return card.modelIdList.some((id) => rejectedList.includes(id));
  }

  /** 一段可以標很多張卡；再按一次取消 */
  function toggleRejected(clipId: string, card: CompareCard) {
    const rejectedList = rejectedByClip.value[clipId] ?? [];
    const nextList = isRejected(clipId, card)
      ? rejectedList.filter((id) => !card.modelIdList.includes(id))
      : [...new Set([...rejectedList, ...card.modelIdList])];
    rejectedByClip.value = { ...rejectedByClip.value, [clipId]: nextList };
  }

  const markedClipCount = computed(
    () => Object.values(rejectedByClip.value).filter((list) => list.length > 0).length,
  );

  const progress = computed(() => {
    const total = clipList.value.length * modelIdList.value.length;
    const finished = Object.values(cells.value).filter((cell) => cell.status === "done" || cell.status === "failed").length;
    return { finished, total };
  });

  /** 揭曉後的總表：「不好」加失敗最少的在上面；沒有文字的結果算失敗 */
  const summaryList = computed(() => {
    const rejectedCardModels = Object.fromEntries(
      clipList.value.map((clip) => [
        clip.id,
        (cardListByClip.value[clip.id] ?? []).filter((card) => isRejected(clip.id, card)).flatMap((card) => card.modelIdList),
      ]),
    );
    const rejectCount = countRejects(rejectedCardModels, modelIdList.value);
    return modelIdList.value
      .map((modelId) => {
        const cellList = clipList.value.map((clip) => cellOf(clip.id, modelId));
        const timeList = cellList.filter((cell) => cell.status === "done").map((cell) => cell.durationMs ?? 0);
        return {
          modelId,
          displayName: displayNameFor(kind.value, modelId),
          rejects: rejectCount[modelId] ?? 0,
          failedCount: cellList.filter((cell) => cell.status === "failed" || (cell.status === "done" && !cell.text)).length,
          averageSeconds: timeList.length > 0 ? timeList.reduce((a, b) => a + b, 0) / timeList.length / 1000 : null,
          isCurrent: modelId === currentModelId(kind.value),
        };
      })
      .sort((a, b) => a.rejects + a.failedCount - (b.rejects + b.failedCount));
  });

  function reveal() {
    isRevealed.value = true;
  }

  // ── 套用 ──

  function isApplicable(clipId: string, modelId: string): boolean {
    const cell = cellOf(clipId, modelId);
    return cell.status === "done" && !!cell.text && !cell.warning && appliedModelByClip.value[clipId] !== modelId;
  }

  async function applyToClip(clipId: string, modelId: string): Promise<boolean> {
    const cell = cellOf(clipId, modelId);
    const clip = clipList.value.find((item) => item.id === clipId);
    if (!clip || cell.status !== "done" || !cell.text) return false;
    const record = historyStore.transcriptionList.find((item) => item.id === clipId) ?? clip.record;
    const result = await historyStore.applyComparedText(
      record,
      kind.value === "stt" ? "transcribe" : "enhance",
      cell.text,
      cell.durationMs ?? 0,
    );
    if (!result.ok || !result.record) {
      applyErrorByClip.value = { ...applyErrorByClip.value, [clipId]: result.errorKey ?? "history.retranscribeFailed" };
      return false;
    }
    clip.record = result.record;
    const nextErrors = { ...applyErrorByClip.value };
    delete nextErrors[clipId];
    applyErrorByClip.value = nextErrors;
    appliedModelByClip.value = { ...appliedModelByClip.value, [clipId]: modelId };
    if (kind.value === "stt" && clip.hadCleanup) {
      const cleanup = await historyStore.reEnhanceRecord(result.record);
      if (!cleanup.ok) {
        applyErrorByClip.value = { ...applyErrorByClip.value, [clipId]: cleanup.errorKey ?? "history.reEnhanceFailed" };
      }
    }
    return true;
  }

  async function apply(clipId: string, modelId: string) {
    if (isApplying.value) return;
    isApplying.value = true;
    try {
      await applyToClip(clipId, modelId);
    } finally {
      isApplying.value = false;
    }
  }

  /** 把一個模型的結果套用到全部紀錄（失敗、空白、有警告的跳過）；回傳套用了幾段 */
  async function applyAll(modelId: string): Promise<number> {
    if (isApplying.value) return 0;
    isApplying.value = true;
    let appliedCount = 0;
    try {
      for (const clip of clipList.value) {
        if (!isApplicable(clip.id, modelId)) continue;
        if (await applyToClip(clip.id, modelId)) appliedCount += 1;
      }
    } finally {
      isApplying.value = false;
      void historyStore.refreshDashboard();
    }
    return appliedCount;
  }

  function countApplicable(modelId: string): number {
    return clipList.value.filter((clip) => isApplicable(clip.id, modelId)).length;
  }

  /** 潤稿模型屬於另一個服務時，先切服務（會重設成該服務的預設模型），再存模型 */
  async function setAsMyModel(modelId: string) {
    if (kind.value === "stt") {
      await settingsStore.saveWhisperModel(modelId as WhisperModelId);
      return;
    }
    const provider = getProviderIdForModel(modelId);
    if (provider !== settingsStore.selectedLlmProviderId) {
      await settingsStore.saveLlmProvider(provider);
    }
    await settingsStore.saveLlmModel(modelId as LlmModelId);
  }

  function clearResults() {
    clipList.value = [];
    modelIdList.value = [];
    cells.value = {};
    blindOrderByClip.value = {};
    rejectedByClip.value = {};
    appliedModelByClip.value = {};
    applyErrorByClip.value = {};
    isRevealed.value = false;
  }

  function reset() {
    stop();
    activeRun = null;
    isRunning.value = false;
    clearResults();
  }

  return {
    maxClipCount: MAX_COMPARE_CLIPS,
    maxModelCount: MAX_COMPARE_MODELS,
    kind,
    clipList,
    modelIdList,
    isBlind,
    isRunning,
    isApplying,
    progress,
    markedClipCount,
    summaryList,
    appliedModelByClip,
    applyErrorByClip,
    modelOptionsFor,
    initialModelSelection,
    addCustomModel,
    removeCustomModel,
    prepareClips,
    estimate,
    start,
    stop,
    retryCell,
    cellOf,
    cardListByClip,
    cardLabel,
    isRejected,
    toggleRejected,
    reveal,
    apply,
    applyAll,
    countApplicable,
    setAsMyModel,
    reset,
  };
});
