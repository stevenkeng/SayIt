// Fork：上課錄音檔轉錄。選一個音檔 → Rust 解碼並在安靜處切段 → 一段一段送語音模型 →（可選）分段潤稿。
// 結果只放記憶體；使用者複製或匯出成 .md。切出來的 WAV 放在 App 資料夾的 lecture-jobs，換檔或清除時刪掉。
import { defineStore } from "pinia";
import { computed, ref } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import type { UnlistenFn } from "@tauri-apps/api/event";
import i18n from "../i18n";
import type { TranscriptionResult } from "../types/audio";
import { LECTURE_PREPARE_PROGRESS, listenToEvent } from "../composables/useTauriEvents";
import {
  OPENROUTER_MODEL_PREFIX,
  findLlmModelConfig,
  findWhisperModelConfig,
  getApiModelName,
  getSttProviderForModel,
} from "../lib/modelRegistry";
import { getClaudeThinkingRule } from "../lib/thinking";
import { getDefaultMaxTokens, getProviderIdForModel } from "../lib/llmProvider";
import { enhanceText } from "../lib/enhancer";
import { applyTranscriptTextTransforms } from "../lib/transcriptTextTransforms";
import { extractErrorMessage, getEnhancementErrorMessage, getTranscriptionErrorMessage } from "../lib/errorUtils";
import {
  ESTIMATED_TOKENS_PER_MINUTE,
  MAX_ATTEMPTS,
  MAX_SPLIT_DEPTH,
  MIN_SPLIT_MS,
  buildLecturePolishInput,
  buildLecturePolishPrompt,
  buildPolishSource,
  buildRawTranscript,
  classifyPolishError,
  classifySttError,
  cleanPolishOutput,
  estimatePolishCost,
  estimatePromptTokens,
  estimateSegmentCount,
  estimateSttCost,
  estimateTextTokens,
  exportBaseName,
  isPolishLengthPlausible,
  retryDelayMs,
  scriptRuleFor,
  splitForPolish,
  tailOf,
  usageCost,
  type LectureChunk,
  type LecturePrepareProgressPayload,
  type LecturePrepared,
  type LectureSplit,
  type TokenPrice,
  type TranscriptPart,
} from "../lib/forkLecture";
import { useForkModelCompareStore, type CompareModelOption } from "./useForkModelCompareStore";
import { getEffectiveTranscriptLocale } from "./useHistoryStore";
import { useSettingsStore } from "./useSettingsStore";
import { useVocabularyStore } from "./useVocabularyStore";

export const LECTURE_CONCURRENCY = 3;
/** 使用者說過想用的語音模型：有 OpenRouter 金鑰、沒選過別的就預選它 */
export const PREFERRED_LECTURE_STT_MODEL_ID = `${OPENROUTER_MODEL_PREFIX}microsoft/mai-transcribe-2.5`;
const POLISH_MAX_ATTEMPTS = 3;
const POLISH_MIN_SPLIT_CHARS = 300;

const STORAGE_KEY = {
  sttModel: "fork.lecture.sttModel",
  llmModel: "fork.lecture.llmModel",
  polishEnabled: "fork.lecture.polishEnabled",
  courseInfo: "fork.lecture.courseInfo",
};

export const AUDIO_FILE_EXTENSION_LIST = [
  "m4a", "mp3", "wav", "aac", "mp4", "mov", "flac", "ogg", "oga", "opus", "webm", "mkv", "caf", "aiff", "aif", "wma", "amr", "3gp",
];

export interface LecturePart extends TranscriptPart {
  id: string;
  filePath: string;
  attempts: number;
  splitDepth: number;
  errorMessage: string;
}

export type PolishSegmentStatus = "queued" | "running" | "done" | "fallback";

export interface PolishSegment {
  id: string;
  raw: string;
  status: PolishSegmentStatus;
  text: string;
  attempts: number;
  /** 退回原文的原因（介面顯示） */
  errorMessage: string;
}

interface Run {
  stopped: boolean;
  fatalMessage: string;
  abort: AbortController;
}

const t = (key: string, params?: Record<string, unknown>) => i18n.global.t(key, params ?? {});

function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStored(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // 存不了就只在這次使用
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Rust 的錯誤代碼 → 介面訊息 */
export function prepareErrorMessage(error: unknown): string {
  const message = extractErrorMessage(error);
  if (message.startsWith("LECTURE_NOT_FOUND")) return t("forkLecture.errors.notFound");
  if (message.startsWith("LECTURE_UNSUPPORTED")) return t("forkLecture.errors.unsupported");
  if (message.startsWith("LECTURE_NO_AUDIO")) return t("forkLecture.errors.noAudio");
  if (message.startsWith("LECTURE_CANCELLED")) return "";
  return t("forkLecture.errors.prepareFailed", { detail: message.slice(0, 200) });
}

export const useForkLectureStore = defineStore("forkLecture", () => {
  const settingsStore = useSettingsStore();
  const vocabularyStore = useVocabularyStore();
  const compareStore = useForkModelCompareStore();

  // ── 檔案 ──
  const sourcePath = ref("");
  const prepared = ref<LecturePrepared | null>(null);
  const isPreparing = ref(false);
  const prepareProgress = ref<LecturePrepareProgressPayload | null>(null);
  const prepareError = ref("");

  // ── 設定 ──
  const sttModelId = ref(readStored(STORAGE_KEY.sttModel) ?? "");
  const llmModelId = ref(readStored(STORAGE_KEY.llmModel) ?? "");
  const isPolishEnabled = ref(readStored(STORAGE_KEY.polishEnabled) === "true");
  const courseInfo = ref(readStored(STORAGE_KEY.courseInfo) ?? "");

  // ── 轉錄 ──
  const partList = ref<LecturePart[]>([]);
  const isTranscribing = ref(false);
  const transcribeError = ref("");
  /** 每次成功送出的音訊長度：算實際費用 */
  const billedChunkMsList = ref<number[]>([]);
  const billedSttModelId = ref("");

  // ── 潤稿 ──
  const segmentList = ref<PolishSegment[]>([]);
  const isPolishing = ref(false);
  const polishError = ref("");
  const polishUsage = ref({ promptTokens: 0, completionTokens: 0, requestsWithoutUsage: 0 });
  const billedLlmModelId = ref("");

  let activeRun: Run | null = null;
  let segmentSerial = 0;

  // ── 模型 ──

  const sttOptionList = computed<CompareModelOption[]>(() => compareStore.modelOptionsFor("stt"));
  const llmOptionList = computed<CompareModelOption[]>(() => compareStore.modelOptionsFor("cleanup"));

  function pickInitial(optionList: CompareModelOption[], saved: string, preferred: string[]): string {
    const usable = optionList.filter((option) => option.hasKey);
    for (const id of [saved, ...preferred]) {
      if (id && usable.some((option) => option.id === id)) return id;
    }
    return usable[0]?.id ?? optionList.find((option) => option.isCurrent)?.id ?? "";
  }

  /** 頁面打開時呼叫：設定頁的金鑰讀進來之後，才知道哪些模型能用 */
  function initModels() {
    sttModelId.value = pickInitial(sttOptionList.value, sttModelId.value, [
      PREFERRED_LECTURE_STT_MODEL_ID,
      settingsStore.selectedWhisperModelId,
    ]);
    llmModelId.value = pickInitial(llmOptionList.value, llmModelId.value, [settingsStore.selectedLlmModelId]);
  }

  function setSttModel(id: string) {
    sttModelId.value = id;
    writeStored(STORAGE_KEY.sttModel, id);
  }

  function setLlmModel(id: string) {
    llmModelId.value = id;
    writeStored(STORAGE_KEY.llmModel, id);
  }

  function setPolishEnabled(enabled: boolean) {
    isPolishEnabled.value = enabled;
    writeStored(STORAGE_KEY.polishEnabled, String(enabled));
  }

  function setCourseInfo(text: string) {
    courseInfo.value = text;
    writeStored(STORAGE_KEY.courseInfo, text);
  }

  // ── 費用 ──

  function sttPerHour(modelId: string): number {
    return findWhisperModelConfig(modelId)?.costPerHour ?? 0;
  }

  function tokenPrice(modelId: string): TokenPrice | null {
    const config = findLlmModelConfig(modelId);
    if (!config || config.outputCostPerMillion <= 0) return null;
    return { inputPerMillion: config.inputCostPerMillion, outputPerMillion: config.outputCostPerMillion };
  }

  /** 關不掉思考的模型（Opus 5.5、OpenRouter 的 Sonnet 5.5）：思考 token 照輸出計費，估不出來 */
  function willThink(modelId: string): boolean {
    const provider = getProviderIdForModel(modelId);
    if (provider !== "anthropic" && provider !== "openrouter") return false;
    const rule = getClaudeThinkingRule(getApiModelName(modelId));
    return rule === "alwaysOn" || (rule === "betweenTools" && provider === "openrouter");
  }

  const sentChunkList = computed<LectureChunk[]>(() => prepared.value?.chunks.filter((chunk) => !chunk.isSilent) ?? []);

  const polishSourceText = computed(() => buildPolishSource(partList.value));

  const estimate = computed(() => {
    const durationList = sentChunkList.value.map((chunk) => chunk.endMs - chunk.startMs);
    const stt = estimateSttCost(durationList, sttPerHour(sttModelId.value));
    // 已經有逐字稿就用真的字數；還沒有就用錄音長度估
    const text = polishSourceText.value;
    const transcriptTokens = text
      ? estimateTextTokens(text)
      : Math.ceil((durationList.reduce((sum, ms) => sum + ms, 0) / 60_000) * ESTIMATED_TOKENS_PER_MINUTE);
    const segmentCount = text
      ? splitForPolish(text).length
      : estimateSegmentCount(Math.ceil(transcriptTokens / 1.3));
    const polish = estimatePolishCost(
      transcriptTokens,
      segmentCount,
      estimatePromptTokens(courseInfo.value, 50),
      tokenPrice(llmModelId.value),
    );
    return {
      stt,
      polish: isPolishEnabled.value ? polish : 0,
      polishWillThink: isPolishEnabled.value && willThink(llmModelId.value),
      isFromTranscript: text !== "",
    };
  });

  const actualCost = computed(() => {
    const stt = billedChunkMsList.value.length > 0
      ? estimateSttCost(billedChunkMsList.value, sttPerHour(billedSttModelId.value))
      : 0;
    const usage = polishUsage.value;
    const polish = usage.promptTokens + usage.completionTokens > 0
      ? usageCost(usage.promptTokens, usage.completionTokens, tokenPrice(billedLlmModelId.value))
      : 0;
    return { stt, polish, requestsWithoutUsage: usage.requestsWithoutUsage };
  });

  // ── 結果 ──

  const rawTranscript = computed(() =>
    buildRawTranscript(partList.value, (range) => t("forkLecture.failedPartMarker", { range })),
  );

  const polishedTranscript = computed(() =>
    segmentList.value.map((segment) => (segment.status === "done" ? segment.text : segment.raw)).join("\n\n"),
  );

  const transcribeProgress = computed(() => {
    const sentList = partList.value.filter((part) => part.status !== "skipped");
    return {
      done: sentList.filter((part) => part.status === "done").length,
      failed: sentList.filter((part) => part.status === "failed").length,
      total: sentList.length,
    };
  });

  const polishProgress = computed(() => ({
    done: segmentList.value.filter((segment) => segment.status === "done" || segment.status === "fallback").length,
    fallback: segmentList.value.filter((segment) => segment.status === "fallback").length,
    total: segmentList.value.length,
  }));

  const hasTranscript = computed(() => partList.value.some((part) => part.status === "done"));
  const isPolishFinished = computed(
    () => segmentList.value.length > 0 && segmentList.value.every((segment) => segment.status === "done" || segment.status === "fallback"),
  );

  // ── 選檔與切段 ──

  async function pickFile(): Promise<void> {
    const selected = await open({
      multiple: false,
      directory: false,
      filters: [
        { name: t("forkLecture.audioFilter"), extensions: AUDIO_FILE_EXTENSION_LIST },
        { name: t("forkLecture.allFilesFilter"), extensions: ["*"] },
      ],
    });
    if (typeof selected === "string" && selected) await prepareFile(selected);
  }

  async function prepareFile(path: string): Promise<void> {
    if (isPreparing.value || isTranscribing.value || isPolishing.value) return;
    await clear();
    sourcePath.value = path;
    isPreparing.value = true;
    prepareProgress.value = null;
    let unlisten: UnlistenFn | null = null;
    try {
      unlisten = await listenToEvent<LecturePrepareProgressPayload>(LECTURE_PREPARE_PROGRESS, (event) => {
        prepareProgress.value = event.payload;
      });
      const result = await invoke<LecturePrepared>("fork_lecture_prepare", { sourcePath: path });
      prepared.value = result;
      partList.value = result.chunks.map((chunk) => ({
        id: `p${chunk.index}`,
        filePath: chunk.filePath,
        startMs: chunk.startMs,
        endMs: chunk.endMs,
        status: chunk.isSilent ? "skipped" : "queued",
        text: "",
        attempts: 0,
        splitDepth: 0,
        errorMessage: "",
      }));
      if (result.chunks.every((chunk) => chunk.isSilent)) prepareError.value = t("forkLecture.errors.allSilent");
    } catch (error) {
      prepareError.value = prepareErrorMessage(error);
      if (!prepareError.value) sourcePath.value = "";
    } finally {
      unlisten?.();
      isPreparing.value = false;
    }
  }

  async function cancelPrepare(): Promise<void> {
    await invoke("fork_lecture_cancel_prepare");
  }

  // ── 轉錄 ──

  function newRun(): Run {
    activeRun?.abort.abort();
    const run: Run = { stopped: false, fatalMessage: "", abort: new AbortController() };
    activeRun = run;
    return run;
  }

  function stop() {
    if (!activeRun) return;
    activeRun.stopped = true;
    activeRun.abort.abort();
  }

  function replacePart(id: string, replacementList: LecturePart[]) {
    const index = partList.value.findIndex((part) => part.id === id);
    if (index >= 0) partList.value.splice(index, 1, ...replacementList);
  }

  function findPart(id: string): LecturePart | undefined {
    return partList.value.find((part) => part.id === id);
  }

  /** 送一段；失敗就重試，重試不完或檔案太大就切成兩段放回佇列。回傳要加進佇列前面的新段 */
  async function transcribePart(run: Run, id: string, termList: string[]): Promise<string[]> {
    const modelId = sttModelId.value;
    for (;;) {
      const part = findPart(id);
      if (!part) return [];
      if (run.stopped) {
        part.status = "queued";
        return [];
      }
      part.status = "running";
      try {
        const apiKey = await settingsStore.readApiKeyForRequest(getSttProviderForModel(modelId));
        if (!apiKey) throw new Error("API_KEY_MISSING");
        const result = await invoke<TranscriptionResult>("retranscribe_from_file", {
          filePath: part.filePath,
          apiKey,
          vocabularyTermList: termList.length > 0 ? termList : null,
          modelId,
          language: settingsStore.getWhisperLanguageCode(modelId),
        });
        // 停止後才回來的結果也留著：這次已經付費
        part.text = applyTranscriptTextTransforms(result.rawText ?? "", getEffectiveTranscriptLocale(settingsStore)).trim();
        part.status = "done";
        part.errorMessage = "";
        billedChunkMsList.value.push(part.endMs - part.startMs);
        return [];
      } catch (error) {
        const message = extractErrorMessage(error);
        const kind = classifySttError(message);
        part.attempts += 1;
        part.errorMessage = getTranscriptionErrorMessage(error);
        if (kind === "fatal") {
          part.status = "failed";
          run.fatalMessage = part.errorMessage;
          run.stopped = true;
          return [];
        }
        const canSplit = part.endMs - part.startMs >= MIN_SPLIT_MS && part.splitDepth < MAX_SPLIT_DEPTH;
        if (kind === "split" || part.attempts >= MAX_ATTEMPTS) {
          if (canSplit) return await splitPart(part);
          part.status = "failed";
          return [];
        }
        part.status = "queued";
        await sleep(retryDelayMs(part.attempts));
      }
    }
  }

  async function splitPart(part: LecturePart): Promise<string[]> {
    try {
      const split = await invoke<LectureSplit>("fork_lecture_split_chunk", { filePath: part.filePath });
      const halfList: LecturePart[] = [split.first, split.second].map((chunk, index) => ({
        id: `${part.id}${index === 0 ? "a" : "b"}`,
        filePath: chunk.filePath,
        startMs: part.startMs + chunk.startMs,
        endMs: part.startMs + chunk.endMs,
        status: chunk.isSilent ? "skipped" : "queued",
        text: "",
        attempts: 0,
        splitDepth: part.splitDepth + 1,
        errorMessage: "",
      }));
      replacePart(part.id, halfList);
      return halfList.filter((half) => half.status === "queued").map((half) => half.id);
    } catch (error) {
      part.status = "failed";
      part.errorMessage = t("forkLecture.errors.splitFailed", { detail: extractErrorMessage(error).slice(0, 200) });
      return [];
    }
  }

  async function runTranscription(): Promise<void> {
    const run = newRun();
    isTranscribing.value = true;
    transcribeError.value = "";
    billedSttModelId.value = sttModelId.value;
    const queue = partList.value.filter((part) => part.status === "queued").map((part) => part.id);
    try {
      const termList = await vocabularyStore.getWhisperTermList(settingsStore.isSmartDictionaryEnabled);
      const worker = async () => {
        while (queue.length > 0 && !run.stopped) {
          const id = queue.shift()!;
          const addedList = await transcribePart(run, id, termList);
          queue.unshift(...addedList);
        }
      };
      await Promise.all(Array.from({ length: LECTURE_CONCURRENCY }, worker));
    } catch (error) {
      run.fatalMessage = getTranscriptionErrorMessage(error);
    } finally {
      for (const part of partList.value) {
        if (part.status === "running") part.status = "queued";
      }
      transcribeError.value = run.fatalMessage;
      if (activeRun === run) isTranscribing.value = false;
    }
    const isComplete = partList.value.every((part) => part.status === "done" || part.status === "skipped");
    if (isComplete && !run.stopped && isPolishEnabled.value && hasTranscript.value) await startPolish();
  }

  async function startTranscription(): Promise<void> {
    if (!prepared.value || isTranscribing.value || isPolishing.value) return;
    for (const part of partList.value) {
      if (part.status === "failed") {
        part.status = "queued";
        part.attempts = 0;
      }
    }
    segmentList.value = [];
    await runTranscription();
  }

  // ── 潤稿 ──

  function newSegment(raw: string): PolishSegment {
    segmentSerial += 1;
    return { id: `s${segmentSerial}`, raw, status: "queued", text: "", attempts: 0, errorMessage: "" };
  }

  function findSegment(id: string): PolishSegment | undefined {
    return segmentList.value.find((segment) => segment.id === id);
  }

  function previousContextFor(id: string): string {
    const index = segmentList.value.findIndex((segment) => segment.id === id);
    return index > 0 ? tailOf(segmentList.value[index - 1].raw) : "";
  }

  async function polishSegment(run: Run, id: string, systemPrompt: string): Promise<string[]> {
    const modelId = llmModelId.value;
    const transcriptLocale = getEffectiveTranscriptLocale(settingsStore);
    for (;;) {
      const segment = findSegment(id);
      if (!segment) return [];
      if (run.stopped) {
        segment.status = "queued";
        return [];
      }
      segment.status = "running";
      try {
        const termList = await vocabularyStore.getAiTermList(segment.raw);
        const result = await enhanceText(
          buildLecturePolishInput(segment.raw, {
            courseInfo: courseInfo.value,
            termList,
            previousContext: previousContextFor(id),
          }),
          () => settingsStore.readApiKeyForRequest(getProviderIdForModel(modelId)),
          {
            systemPrompt,
            modelId,
            thinking: "off",
            transcriptLocale,
            maxTokens: getDefaultMaxTokens(getProviderIdForModel(modelId)),
            signal: run.abort.signal,
          },
        );
        if (result.usage) {
          polishUsage.value.promptTokens += result.usage.promptTokens;
          polishUsage.value.completionTokens += result.usage.completionTokens;
        } else {
          polishUsage.value.requestsWithoutUsage += 1;
        }
        const text = result.isRawFallback ? "" : cleanPolishOutput(result.text);
        segment.attempts += 1;
        if (text && isPolishLengthPlausible(segment.raw, text)) {
          segment.text = text;
          segment.status = "done";
          segment.errorMessage = "";
          return [];
        }
        // 空的、被摘要、或自己加了內容：重送；還是不對就保留原文
        if (segment.attempts >= POLISH_MAX_ATTEMPTS) {
          segment.status = "fallback";
          segment.errorMessage = t(text ? "forkLecture.polishLengthChanged" : "forkLecture.polishEmpty");
          return [];
        }
      } catch (error) {
        if (run.stopped) {
          segment.status = "queued";
          return [];
        }
        const message = extractErrorMessage(error);
        const kind = classifyPolishError(error, message);
        segment.attempts += 1;
        segment.errorMessage = message === "API Key not configured"
          ? getTranscriptionErrorMessage(new Error("API_KEY_MISSING"))
          : getEnhancementErrorMessage(error);
        if (kind === "fatal") {
          segment.status = "queued";
          run.fatalMessage = segment.errorMessage;
          run.stopped = true;
          return [];
        }
        const isLastAttempt = segment.attempts >= POLISH_MAX_ATTEMPTS;
        if (kind === "split" || isLastAttempt) {
          if (segment.raw.length >= POLISH_MIN_SPLIT_CHARS) return splitSegment(segment);
          segment.status = "fallback";
          return [];
        }
        segment.status = "queued";
        await sleep(retryDelayMs(segment.attempts));
      }
    }
  }

  function splitSegment(segment: PolishSegment): string[] {
    const halfList = splitForPolish(segment.raw, Math.ceil(segment.raw.length / 2) + 20).map(newSegment);
    if (halfList.length < 2) {
      segment.status = "fallback";
      return [];
    }
    const index = segmentList.value.findIndex((item) => item.id === segment.id);
    segmentList.value.splice(index, 1, ...halfList);
    return halfList.map((half) => half.id);
  }

  async function runPolish(): Promise<void> {
    const run = newRun();
    isPolishing.value = true;
    polishError.value = "";
    billedLlmModelId.value = llmModelId.value;
    const systemPrompt = buildLecturePolishPrompt(scriptRuleFor(getEffectiveTranscriptLocale(settingsStore)));
    const queue = segmentList.value.filter((segment) => segment.status === "queued").map((segment) => segment.id);
    try {
      const worker = async () => {
        while (queue.length > 0 && !run.stopped) {
          const id = queue.shift()!;
          const addedList = await polishSegment(run, id, systemPrompt);
          queue.unshift(...addedList);
        }
      };
      await Promise.all(Array.from({ length: LECTURE_CONCURRENCY }, worker));
    } finally {
      for (const segment of segmentList.value) {
        if (segment.status === "running") segment.status = "queued";
      }
      polishError.value = run.fatalMessage;
      if (activeRun === run) isPolishing.value = false;
    }
  }

  /** 從頭潤稿（換了模型或課程資訊也用這個） */
  async function startPolish(): Promise<void> {
    if (!hasTranscript.value || isTranscribing.value || isPolishing.value) return;
    segmentList.value = splitForPolish(polishSourceText.value).map(newSegment);
    polishUsage.value = { promptTokens: 0, completionTokens: 0, requestsWithoutUsage: 0 };
    await runPolish();
  }

  /** 停止後繼續、或重送退回原文的段 */
  async function resumePolish(): Promise<void> {
    if (isTranscribing.value || isPolishing.value || segmentList.value.length === 0) return;
    for (const segment of segmentList.value) {
      if (segment.status === "fallback") {
        segment.status = "queued";
        segment.attempts = 0;
      }
    }
    await runPolish();
  }

  // ── 匯出 ──

  async function copyText(kind: "raw" | "polished"): Promise<void> {
    await invoke("copy_to_clipboard", { text: kind === "raw" ? rawTranscript.value : polishedTranscript.value });
  }

  /** 回傳存檔的路徑；使用者取消回傳 null */
  async function exportText(kind: "raw" | "polished"): Promise<string | null> {
    const baseName = exportBaseName(sourcePath.value);
    const suffix = t(kind === "raw" ? "forkLecture.exportSuffixRaw" : "forkLecture.exportSuffixPolished");
    const path = await save({
      defaultPath: `${baseName}-${suffix}.md`,
      filters: [{ name: "Markdown", extensions: ["md", "txt"] }],
    });
    if (!path) return null;
    const body = kind === "raw" ? rawTranscript.value : polishedTranscript.value;
    await invoke("fork_lecture_write_text", { path, contents: `# ${baseName}（${suffix}）\n\n${body}\n` });
    return path;
  }

  // ── 清除 ──

  async function clear(): Promise<void> {
    stop();
    activeRun = null;
    const jobId = prepared.value?.jobId;
    prepared.value = null;
    sourcePath.value = "";
    prepareError.value = "";
    prepareProgress.value = null;
    partList.value = [];
    segmentList.value = [];
    transcribeError.value = "";
    polishError.value = "";
    billedChunkMsList.value = [];
    polishUsage.value = { promptTokens: 0, completionTokens: 0, requestsWithoutUsage: 0 };
    isTranscribing.value = false;
    isPolishing.value = false;
    if (jobId) {
      try {
        await invoke("fork_lecture_delete_job", { jobId });
      } catch {
        // 刪不掉也沒關係：下次選檔時會刪掉 24 小時前的資料夾
      }
    }
  }

  return {
    sourcePath,
    prepared,
    isPreparing,
    prepareProgress,
    prepareError,
    sttModelId,
    llmModelId,
    isPolishEnabled,
    courseInfo,
    partList,
    isTranscribing,
    transcribeError,
    segmentList,
    isPolishing,
    polishError,
    sttOptionList,
    llmOptionList,
    estimate,
    actualCost,
    rawTranscript,
    polishedTranscript,
    transcribeProgress,
    polishProgress,
    hasTranscript,
    isPolishFinished,
    initModels,
    setSttModel,
    setLlmModel,
    setPolishEnabled,
    setCourseInfo,
    pickFile,
    prepareFile,
    cancelPrepare,
    startTranscription,
    startPolish,
    resumePolish,
    stop,
    copyText,
    exportText,
    clear,
  };
});
