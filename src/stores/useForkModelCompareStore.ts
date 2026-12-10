// Fork：歷史紀錄「比較模型」。用選取的錄音跑多個語音模型，結果只放記憶體，不改紀錄；
// 使用者按「使用這個」才寫回（useHistoryStore.applyComparedRawText）。
import { defineStore } from "pinia";
import { computed, ref } from "vue";
import { invoke } from "@tauri-apps/api/core";
import type { TranscriptionRecord } from "../types/transcription";
import type { TranscriptionResult } from "../types/audio";
import type { WhisperModelId } from "../lib/modelRegistry";
import {
  WHISPER_MODEL_LIST,
  findWhisperModelConfig,
  getSttProviderForModel,
  isDeepgramModelId,
  isOpenRouterModelId,
} from "../lib/modelRegistry";
import { calculateWhisperCostCeiling } from "../lib/apiPricing";
import { applyTranscriptTextTransforms } from "../lib/transcriptTextTransforms";
import { detectHallucination } from "../lib/hallucinationDetector";
import { extractErrorMessage, getTranscriptionErrorMessage } from "../lib/errorUtils";
import { captureError } from "../lib/sentry";
import {
  COMPARE_CONCURRENCY,
  MAX_COMPARE_CLIPS,
  MAX_COMPARE_MODELS,
  blindModelOrder,
  buildCompareCards,
  cellKey,
  estimateCompare,
  letterFor,
  tallyVotes,
  type CompareCard,
  type CompareCell,
  type CompareEstimate,
} from "../lib/forkSttCompare";
import { useHistoryStore } from "./useHistoryStore";
import { useSettingsStore } from "./useSettingsStore";
import { useVocabularyStore } from "./useVocabularyStore";

const SAVED_MODELS_KEY = "fork.sttCompare.models";
const SAVED_CUSTOM_MODELS_KEY = "fork.sttCompare.customModels";
const SAVED_HIDE_NAMES_KEY = "fork.sttCompare.hideNames";

export interface CompareClip {
  id: string;
  timestamp: number;
  durationMs: number;
  audioFilePath: string;
  savedRawText: string;
  /** 原本有 AI 整理結果：套用新原文後自動重新整理 */
  hadCleanup: boolean;
}

export interface CompareModelOption {
  id: string;
  displayName: string;
  /** 每小時價格；0＝未知 */
  costPerHour: number;
  hasKey: boolean;
  isCurrent: boolean;
  isCustom: boolean;
}

export interface CompareSkipCount {
  noAudio: number;
  editMode: number;
  overLimit: number;
}

const SERVICE_LABEL = { groq: "Groq", openrouter: "OpenRouter", deepgram: "Deepgram" } as const;

/** 名稱加上服務：Groq 和 OpenRouter 都有「Whisper Large V3」 */
function displayNameFor(modelId: string): string {
  const name = findWhisperModelConfig(modelId)?.displayName ?? modelId;
  return `${name} (${SERVICE_LABEL[getSttProviderForModel(modelId)]})`;
}

function readSavedList(key: string): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export const useForkSttCompareStore = defineStore("forkSttCompare", () => {
  const settingsStore = useSettingsStore();
  const historyStore = useHistoryStore();
  const vocabularyStore = useVocabularyStore();

  const clipList = ref<CompareClip[]>([]);
  const modelIdList = ref<string[]>([]);
  const cells = ref<Record<string, CompareCell>>({});
  const bestByClip = ref<Record<string, string[]>>({});
  const appliedModelByClip = ref<Record<string, string>>({});
  const applyErrorByClip = ref<Record<string, string>>({});
  const isHidingNames = ref(localStorage.getItem(SAVED_HIDE_NAMES_KEY) !== "false");
  const isRevealed = ref(false);
  const isRunning = ref(false);
  const isApplying = ref(false);
  const customModelIdList = ref<string[]>(readSavedList(SAVED_CUSTOM_MODELS_KEY));
  let isStopRequested = false;
  let termListPromise: Promise<string[]> | null = null;

  // ── 選模型 ──

  function hasKeyFor(modelId: string): boolean {
    switch (getSttProviderForModel(modelId)) {
      case "openrouter":
        return settingsStore.openrouterApiKey !== "";
      case "deepgram":
        return settingsStore.deepgramApiKey !== "";
      default:
        return settingsStore.hasGroqApiKey;
    }
  }

  const modelOptionList = computed<CompareModelOption[]>(() => {
    const idList = [
      ...WHISPER_MODEL_LIST.map((model) => model.id as string),
      ...customModelIdList.value,
    ];
    if (!idList.includes(settingsStore.selectedWhisperModelId)) {
      idList.unshift(settingsStore.selectedWhisperModelId);
    }
    return [...new Set(idList)].map((id) => {
      const config = findWhisperModelConfig(id);
      return {
        id,
        displayName: displayNameFor(id),
        costPerHour: config?.costPerHour ?? 0,
        hasKey: hasKeyFor(id),
        isCurrent: id === settingsStore.selectedWhisperModelId,
        isCustom: !WHISPER_MODEL_LIST.some((model) => model.id === id),
      };
    });
  });

  /** 上次選的模型（還在清單上、有金鑰的）；第一次用就預選目前的模型 */
  function initialModelSelection(): string[] {
    const saved = readSavedList(SAVED_MODELS_KEY);
    const usable = new Set(modelOptionList.value.filter((option) => option.hasKey).map((option) => option.id));
    const restored = saved.filter((id) => usable.has(id));
    return restored.length > 0 ? restored : [settingsStore.selectedWhisperModelId];
  }

  /** 加入清單外的模型 ID（OpenRouter slug 或 Deepgram 模型）；回傳加入後的完整 ID */
  function addCustomModel(modelId: string): string | null {
    if (!isOpenRouterModelId(modelId) && !isDeepgramModelId(modelId)) return null;
    if (!customModelIdList.value.includes(modelId)) {
      customModelIdList.value = [...customModelIdList.value, modelId];
      localStorage.setItem(SAVED_CUSTOM_MODELS_KEY, JSON.stringify(customModelIdList.value));
    }
    return modelId;
  }

  function removeCustomModel(modelId: string) {
    customModelIdList.value = customModelIdList.value.filter((id) => id !== modelId);
    localStorage.setItem(SAVED_CUSTOM_MODELS_KEY, JSON.stringify(customModelIdList.value));
  }

  // ── 選錄音 ──

  function prepareClips(recordList: TranscriptionRecord[]): { clipList: CompareClip[]; skip: CompareSkipCount } {
    const skip: CompareSkipCount = { noAudio: 0, editMode: 0, overLimit: 0 };
    const usable: CompareClip[] = [];
    for (const record of recordList) {
      if (record.isEditMode) {
        skip.editMode += 1;
      } else if (!record.audioFilePath) {
        skip.noAudio += 1;
      } else if (usable.length >= MAX_COMPARE_CLIPS) {
        skip.overLimit += 1;
      } else {
        usable.push({
          id: record.id,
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

  function estimate(clips: CompareClip[], models: string[]): CompareEstimate {
    return estimateCompare(
      clips.map((clip) => clip.durationMs),
      models,
      (id) => findWhisperModelConfig(id)?.costPerHour ?? 0,
    );
  }

  // ── 執行 ──

  function effectiveTranscriptLocale(): string {
    return settingsStore.selectedTranscriptionLocale === "auto"
      ? settingsStore.selectedLocale
      : settingsStore.selectedTranscriptionLocale;
  }

  function setCell(clipId: string, modelId: string, cell: CompareCell) {
    cells.value = { ...cells.value, [cellKey(clipId, modelId)]: cell };
  }

  function cellOf(clipId: string, modelId: string): CompareCell {
    return cells.value[cellKey(clipId, modelId)] ?? { status: "queued" };
  }

  async function transcribeCell(clip: CompareClip, modelId: string): Promise<void> {
    setCell(clip.id, modelId, { status: "running" });
    try {
      const apiKey = await settingsStore.readApiKeyForRequest(getSttProviderForModel(modelId));
      if (!apiKey) {
        setCell(clip.id, modelId, { status: "failed", errorMessage: getTranscriptionErrorMessage(new Error("API_KEY_MISSING")) });
        return;
      }
      termListPromise ??= vocabularyStore.getWhisperTermList(settingsStore.isSmartDictionaryEnabled);
      const termList = await termListPromise;
      const result = await invoke<TranscriptionResult>("retranscribe_from_file", {
        filePath: clip.audioFilePath,
        apiKey,
        vocabularyTermList: termList.length > 0 ? termList : null,
        modelId,
        language: settingsStore.getWhisperLanguageCode(modelId),
      });
      void historyStore
        .addApiUsage({
          id: crypto.randomUUID(),
          transcriptionId: clip.id,
          apiType: "whisper",
          model: modelId,
          promptTokens: null,
          completionTokens: null,
          totalTokens: null,
          promptTimeMs: null,
          completionTimeMs: null,
          totalTimeMs: null,
          audioDurationMs: clip.durationMs,
          estimatedCostCeiling: calculateWhisperCostCeiling(clip.durationMs, modelId),
        })
        .catch((err) => captureError(err, { source: "stt-compare", step: "usage" }));

      const text = applyTranscriptTextTransforms(result.rawText ?? "", effectiveTranscriptLocale()).trim();
      const hallucination = detectHallucination({
        rawText: text,
        recordingDurationMs: clip.durationMs > 0 ? clip.durationMs : Number.MAX_SAFE_INTEGER,
        peakEnergyLevel: result.peakEnergyLevel,
        rmsEnergyLevel: result.rmsEnergyLevel,
        noSpeechProbability: result.noSpeechProbability,
      });
      setCell(clip.id, modelId, {
        status: "done",
        text,
        durationMs: Math.round(result.transcriptionDurationMs),
        warning: text === "" ? "empty" : hallucination.isHallucination ? "hallucination" : undefined,
      });
    } catch (err) {
      setCell(clip.id, modelId, {
        status: "failed",
        errorMessage: getTranscriptionErrorMessage(err),
        errorDetail: extractErrorMessage(err).slice(0, 300),
      });
    }
  }

  async function runQueue(jobList: { clip: CompareClip; modelId: string }[]) {
    isRunning.value = true;
    isStopRequested = false;
    let next = 0;
    const worker = async () => {
      while (next < jobList.length && !isStopRequested) {
        const job = jobList[next];
        next += 1;
        await transcribeCell(job.clip, job.modelId);
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(COMPARE_CONCURRENCY, jobList.length) }, worker));
    } finally {
      isRunning.value = false;
      termListPromise = null;
    }
  }

  async function start(clips: CompareClip[], models: string[], hideNames: boolean) {
    const limitedModels = models.slice(0, MAX_COMPARE_MODELS);
    clipList.value = clips;
    modelIdList.value = limitedModels;
    cells.value = {};
    bestByClip.value = {};
    appliedModelByClip.value = {};
    applyErrorByClip.value = {};
    isHidingNames.value = hideNames;
    isRevealed.value = !hideNames;
    localStorage.setItem(SAVED_MODELS_KEY, JSON.stringify(limitedModels));
    localStorage.setItem(SAVED_HIDE_NAMES_KEY, String(hideNames));
    // 一段錄音的所有模型排在一起，結果由上而下依序出現
    const jobList = clips.flatMap((clip) => limitedModels.map((modelId) => ({ clip, modelId })));
    await runQueue(jobList);
  }

  function stop() {
    isStopRequested = true;
  }

  async function retryCell(clipId: string, modelId: string) {
    const clip = clipList.value.find((item) => item.id === clipId);
    if (!clip || isRunning.value) return;
    await runQueue([{ clip, modelId }]);
  }

  // ── 顯示與投票 ──

  function cardListFor(clipId: string): CompareCard[] {
    const order = isHidingNames.value ? blindModelOrder(clipId, modelIdList.value) : modelIdList.value;
    return buildCompareCards(order, (modelId) => cellOf(clipId, modelId));
  }

  /** 卡片標題：盲測時是 A、B（相同結果合併成「A · C」），揭曉後是模型名稱 */
  function cardLabel(clipId: string, card: CompareCard): string {
    if (isHidingNames.value && !isRevealed.value) {
      const order = blindModelOrder(clipId, modelIdList.value);
      return card.modelIdList.map((id) => letterFor(order.indexOf(id))).join(" · ");
    }
    return card.modelIdList.map(displayNameFor).join(" · ");
  }

  function isBest(clipId: string, card: CompareCard): boolean {
    const winnerList = bestByClip.value[clipId] ?? [];
    return card.modelIdList.length > 0 && card.modelIdList.every((id) => winnerList.includes(id));
  }

  /** 每段錄音只能投一張卡；再按一次取消 */
  function toggleBest(clipId: string, card: CompareCard) {
    const next = { ...bestByClip.value };
    if (isBest(clipId, card)) delete next[clipId];
    else next[clipId] = [...card.modelIdList];
    bestByClip.value = next;
  }

  const voteTally = computed(() => tallyVotes(bestByClip.value, modelIdList.value));
  const votedClipCount = computed(() => Object.keys(bestByClip.value).length);

  const progress = computed(() => {
    const total = clipList.value.length * modelIdList.value.length;
    const finished = Object.values(cells.value).filter((cell) => cell.status === "done" || cell.status === "failed").length;
    return { finished, total };
  });

  /** 揭曉後的總表：票數、失敗數、平均秒數 */
  const summaryList = computed(() =>
    modelIdList.value
      .map((modelId) => {
        const doneList = clipList.value
          .map((clip) => cellOf(clip.id, modelId))
          .filter((cell) => cell.status === "done");
        const failedCount = clipList.value.filter((clip) => cellOf(clip.id, modelId).status === "failed").length;
        const timeList = doneList.map((cell) => cell.durationMs ?? 0);
        return {
          modelId,
          displayName: displayNameFor(modelId),
          votes: voteTally.value[modelId] ?? 0,
          failedCount,
          warningCount: doneList.filter((cell) => cell.warning).length,
          averageSeconds: timeList.length > 0 ? timeList.reduce((a, b) => a + b, 0) / timeList.length / 1000 : null,
          isCurrent: modelId === settingsStore.selectedWhisperModelId,
        };
      })
      .sort((a, b) => b.votes - a.votes),
  );

  function reveal() {
    isRevealed.value = true;
  }

  // ── 套用 ──

  async function applyToClip(clipId: string, modelId: string): Promise<boolean> {
    const cell = cellOf(clipId, modelId);
    const clip = clipList.value.find((item) => item.id === clipId);
    const record = historyStore.transcriptionList.find((item) => item.id === clipId);
    if (!clip || !record || cell.status !== "done" || !cell.text) return false;
    const result = await historyStore.applyComparedRawText(record, cell.text, cell.durationMs ?? 0);
    if (!result.ok || !result.record) {
      applyErrorByClip.value = { ...applyErrorByClip.value, [clipId]: result.errorKey ?? "history.retranscribeFailed" };
      return false;
    }
    const nextErrors = { ...applyErrorByClip.value };
    delete nextErrors[clipId];
    applyErrorByClip.value = nextErrors;
    appliedModelByClip.value = { ...appliedModelByClip.value, [clipId]: modelId };
    if (clip.hadCleanup) {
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

  /** 把一個模型的結果套用到全部錄音（失敗、空白、疑似幻覺的跳過）；回傳套用了幾段 */
  async function applyAll(modelId: string): Promise<number> {
    if (isApplying.value) return 0;
    isApplying.value = true;
    let appliedCount = 0;
    try {
      for (const clip of clipList.value) {
        const cell = cellOf(clip.id, modelId);
        if (cell.status !== "done" || cell.warning || appliedModelByClip.value[clip.id] === modelId) continue;
        if (await applyToClip(clip.id, modelId)) appliedCount += 1;
      }
    } finally {
      isApplying.value = false;
      void historyStore.refreshDashboard();
    }
    return appliedCount;
  }

  function countApplicable(modelId: string): number {
    return clipList.value.filter((clip) => {
      const cell = cellOf(clip.id, modelId);
      return cell.status === "done" && !cell.warning && appliedModelByClip.value[clip.id] !== modelId;
    }).length;
  }

  async function setAsMyModel(modelId: string) {
    try {
      await settingsStore.saveWhisperModel(modelId as WhisperModelId);
    } catch (err) {
      captureError(err, { source: "stt-compare", step: "set-model" });
      throw err;
    }
  }

  function reset() {
    stop();
    clipList.value = [];
    modelIdList.value = [];
    cells.value = {};
    bestByClip.value = {};
    appliedModelByClip.value = {};
    applyErrorByClip.value = {};
    isRevealed.value = false;
  }

  return {
    maxClipCount: MAX_COMPARE_CLIPS,
    maxModelCount: MAX_COMPARE_MODELS,
    clipList,
    modelIdList,
    isHidingNames,
    isRevealed,
    isRunning,
    isApplying,
    customModelIdList,
    modelOptionList,
    progress,
    votedClipCount,
    summaryList,
    appliedModelByClip,
    applyErrorByClip,
    initialModelSelection,
    addCustomModel,
    removeCustomModel,
    prepareClips,
    estimate,
    start,
    stop,
    retryCell,
    cellOf,
    cardListFor,
    cardLabel,
    isBest,
    toggleBest,
    reveal,
    apply,
    applyAll,
    countApplicable,
    setAsMyModel,
    reset,
  };
});
