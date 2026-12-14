// Fork：上課錄音檔轉錄。可一次選好幾個音檔 → Rust 一個一個解碼並在安靜處切段 →
// 先試聽一小段看品質 → 一個檔案接一個檔案送語音模型（檔案內三段同時送）→（可選）分段潤稿。
// 所有檔案共用同一組設定，開始時固定下來。結果只放記憶體；使用者複製或匯出成 .md。
// 切出來的 WAV 放在 App 資料夾的 lecture-jobs，移除檔案或清除時刪掉。
import { defineStore } from "pinia";
import { computed, ref } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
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
  PREVIEW_EXCERPT_MS,
  PREVIEW_MIN_SPLIT_MS,
  buildLecturePolishInput,
  buildLecturePolishPrompt,
  buildPolishSource,
  buildRawTranscript,
  choosePreviewPartIndex,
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
  joinPath,
  needsCostConfirmation,
  numberedFileName,
  retryDelayMs,
  scriptRuleFor,
  splitForPolish,
  tailOf,
  usageCost,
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
/** 「全部匯出」遇到同名檔最多試到「名稱 (20).md」 */
const EXPORT_NAME_ATTEMPTS = 20;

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
  /** 文字來自試聽：沒有再付一次錢 */
  isFromPreview: boolean;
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

/** 已經花掉的錢（含試聽）。價格未知的呼叫不算進金額，另外標記 */
export interface LectureSpend {
  stt: number;
  polish: number;
  hasUnknownPrice: boolean;
  /** API 沒回報 token 用量的潤稿請求數 */
  requestsWithoutUsage: number;
}

export interface LecturePreviewResult {
  id: string;
  sttModelId: string;
  /** 空字串＝這次沒有試潤稿 */
  llmModelId: string;
  courseInfo: string;
  raw: string;
  polished: string;
  /** 潤稿失敗或結果不可信，polished 是空的 */
  polishError: string;
}

export type LectureFileStatus = "waiting" | "decoding" | "ready" | "error";

export interface LectureFile {
  id: string;
  sourcePath: string;
  name: string;
  status: LectureFileStatus;
  prepareProgress: LecturePrepareProgressPayload | null;
  prepareError: string;
  prepared: LecturePrepared | null;
  parts: LecturePart[];
  transcribeError: string;
  segments: PolishSegment[];
  polishError: string;
  spent: LectureSpend;
  /** 試聽用的那段；空字串＝還沒切 */
  previewPartId: string;
  previewList: LecturePreviewResult[];
  previewError: string;
}

/** 開始時固定下來的設定：跑到一半改下拉選單不影響這次 */
interface RunSettings {
  sttModelId: string;
  llmModelId: string;
  isPolishEnabled: boolean;
  courseInfo: string;
}

interface Run {
  stopped: boolean;
  fatalMessage: string;
  /** 造成 fatalMessage 的模型（介面顯示是哪個服務的金鑰有問題） */
  fatalModelId: string;
  abort: AbortController;
  settings: RunSettings;
}

export type LectureRunPhase = "transcribe" | "polish" | "preview";

export interface LectureRunState {
  fileId: string;
  phase: LectureRunPhase;
  /** 這次批次的第幾個檔案（從 1 開始）與總數；試聽和單檔潤稿是 1／1 */
  fileNumber: number;
  fileCount: number;
}

export interface LectureEstimate {
  stt: number | null;
  polish: number | null;
  total: number;
  hasUnknownPrice: boolean;
  polishWillThink: boolean;
  /** 會跑到的檔案數與錄音長度（確認對話框用） */
  fileCount: number;
  durationMs: number;
  /** 試聽過、這次不會再收費的長度 */
  reusedMs: number;
}

export interface LectureRunSummary {
  fileCount: number;
  doneCount: number;
  failedPartCount: number;
  stopped: boolean;
  fatalMessage: string;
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

function emptySpend(): LectureSpend {
  return { stt: 0, polish: 0, hasUnknownPrice: false, requestsWithoutUsage: 0 };
}

function fileNameOf(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

/** Rust 的錯誤代碼 → 介面訊息 */
export function prepareErrorMessage(error: unknown): string {
  const message = extractErrorMessage(error);
  if (message.startsWith("LECTURE_NOT_FOUND")) return t("forkLecture.errors.notFound");
  if (message.startsWith("LECTURE_UNSUPPORTED")) return t("forkLecture.errors.unsupported");
  if (message.startsWith("LECTURE_NO_AUDIO")) return t("forkLecture.errors.noAudio");
  if (message.startsWith("LECTURE_CANCELLED")) return t("forkLecture.errors.cancelled");
  return t("forkLecture.errors.prepareFailed", { detail: message.slice(0, 200) });
}

// ── 單一檔案的查詢（純函式，介面與 store 共用）──

export function sentParts(file: LectureFile): LecturePart[] {
  return file.parts.filter((part) => part.status !== "skipped");
}

export function fileProgress(file: LectureFile) {
  const sentList = sentParts(file);
  return {
    done: sentList.filter((part) => part.status === "done").length,
    failed: sentList.filter((part) => part.status === "failed").length,
    total: sentList.length,
  };
}

export function polishProgress(file: LectureFile) {
  return {
    done: file.segments.filter((segment) => segment.status === "done" || segment.status === "fallback").length,
    fallback: file.segments.filter((segment) => segment.status === "fallback").length,
    total: file.segments.length,
  };
}

/** 試聽的結果在整批轉錄時才放進段落，所以有 done 的段＝真的開始轉錄過 */
export function hasTranscript(file: LectureFile): boolean {
  return file.parts.some((part) => part.status === "done");
}

/** 每段都轉好了（沒聲音的段不算） */
export function isTranscriptComplete(file: LectureFile): boolean {
  return file.status === "ready" &&
    file.parts.length > 0 &&
    file.parts.every((part) => part.status === "done" || part.status === "skipped");
}

export function isPolishFinished(file: LectureFile): boolean {
  return file.segments.length > 0 &&
    file.segments.every((segment) => segment.status === "done" || segment.status === "fallback");
}

/** 還有要送的段（排隊中或失敗） */
export function hasPendingParts(file: LectureFile): boolean {
  return file.parts.some((part) => part.status === "queued" || part.status === "failed");
}

export function rawTranscriptOf(file: LectureFile): string {
  return buildRawTranscript(file.parts, (range) => t("forkLecture.failedPartMarker", { range }));
}

export function polishedTranscriptOf(file: LectureFile): string {
  return file.segments.map((segment) => (segment.status === "done" ? segment.text : segment.raw)).join("\n\n");
}

export function spentTotal(file: LectureFile): number {
  return file.spent.stt + file.spent.polish;
}

/** 試聽片段的時間範圍；還沒切出來時回傳預計的範圍 */
export function previewRange(file: LectureFile): { startMs: number; endMs: number } | null {
  if (!file.prepared) return null;
  const part = file.parts.find((item) => item.id === file.previewPartId);
  if (part) return { startMs: part.startMs, endMs: part.endMs };
  const index = choosePreviewPartIndex(file.parts, file.prepared.durationMs);
  if (index < 0) return null;
  const candidate = file.parts[index];
  const length = candidate.endMs - candidate.startMs;
  return {
    startMs: candidate.startMs,
    endMs: length > PREVIEW_MIN_SPLIT_MS ? candidate.startMs + PREVIEW_EXCERPT_MS : candidate.endMs,
  };
}

/** 還沒開始轉錄（試聽之外沒有付過語音的錢）：可以試聽 */
export function canPreview(file: LectureFile): boolean {
  return file.status === "ready" &&
    !hasTranscript(file) &&
    previewRange(file) !== null;
}

export const useForkLectureStore = defineStore("forkLecture", () => {
  const settingsStore = useSettingsStore();
  const vocabularyStore = useVocabularyStore();
  const compareStore = useForkModelCompareStore();

  // ── 檔案 ──
  const fileList = ref<LectureFile[]>([]);
  const isDecoding = ref(false);
  let fileSerial = 0;
  let segmentSerial = 0;
  let previewSerial = 0;

  // ── 設定 ──
  const sttModelId = ref(readStored(STORAGE_KEY.sttModel) ?? "");
  const llmModelId = ref(readStored(STORAGE_KEY.llmModel) ?? "");
  const isPolishEnabled = ref(readStored(STORAGE_KEY.polishEnabled) === "true");
  const courseInfo = ref(readStored(STORAGE_KEY.courseInfo) ?? "");

  // ── 執行 ──
  const runState = ref<LectureRunState | null>(null);
  /** 讓整批停下來的錯誤（金鑰錯、額度用完） */
  const runError = ref("");
  const runErrorModelId = ref("");
  let activeRun: Run | null = null;

  const isRunning = computed(() => runState.value !== null);

  function findFile(id: string): LectureFile | undefined {
    return fileList.value.find((file) => file.id === id);
  }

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

  /** 設定頁的金鑰讀進來之後，才知道哪些模型能用：頁面在金鑰改變時呼叫 */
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

  function currentSettings(): RunSettings {
    return {
      sttModelId: sttModelId.value,
      llmModelId: llmModelId.value,
      isPolishEnabled: isPolishEnabled.value,
      courseInfo: courseInfo.value,
    };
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

  function addSttSpend(file: LectureFile, modelId: string, ms: number) {
    const cost = estimateSttCost([ms], sttPerHour(modelId));
    if (cost === null) file.spent.hasUnknownPrice = true;
    else file.spent.stt += cost;
  }

  function addPolishSpend(file: LectureFile, modelId: string, usage: { promptTokens: number; completionTokens: number } | null | undefined) {
    if (!usage) {
      file.spent.requestsWithoutUsage += 1;
      return;
    }
    const cost = usageCost(usage.promptTokens, usage.completionTokens, tokenPrice(modelId));
    if (cost === null) file.spent.hasUnknownPrice = true;
    else file.spent.polish += cost;
  }

  /** 試聽過、這次會直接沿用的段 */
  function reusablePreviewPart(file: LectureFile, settings: RunSettings): { part: LecturePart; result: LecturePreviewResult } | null {
    const part = file.parts.find((item) => item.id === file.previewPartId);
    if (!part || part.status === "done" || part.status === "skipped") return null;
    const result = [...file.previewList].reverse().find((item) => item.sttModelId === settings.sttModelId && item.raw !== "");
    return result ? { part, result } : null;
  }

  function polishTokensFromDuration(ms: number): number {
    return Math.ceil((ms / 60_000) * ESTIMATED_TOKENS_PER_MINUTE);
  }

  /** 一個檔案還要花多少：還沒送的段＋還沒潤的稿 */
  function estimateFile(file: LectureFile, settings: RunSettings) {
    if (file.status !== "ready") return { stt: 0, polish: 0, hasUnknownPrice: false, durationMs: 0, reusedMs: 0, willRun: false };
    const reuse = reusablePreviewPart(file, settings);
    const pendingList = file.parts.filter(
      (part) => (part.status === "queued" || part.status === "failed") && part.id !== reuse?.part.id,
    );
    const pendingMsList = pendingList.map((part) => part.endMs - part.startMs);
    const pendingMs = pendingMsList.reduce((sum, ms) => sum + ms, 0);
    const stt = pendingMsList.length > 0 ? estimateSttCost(pendingMsList, sttPerHour(settings.sttModelId)) : 0;

    let polish: number | null = 0;
    const willPolish = settings.isPolishEnabled;
    if (willPolish) {
      const price = tokenPrice(settings.llmModelId);
      const promptTokens = estimatePromptTokens(settings.courseInfo, 50);
      const transcriptWillChange = pendingList.length > 0 || reuse !== null;
      if (transcriptWillChange || file.segments.length === 0) {
        // 轉錄完會整份重新潤稿：已經有的字用字數估，還沒轉的用長度估
        const doneText = buildPolishSource(file.parts);
        const reuseText = reuse?.result.raw ?? "";
        const tokens = estimateTextTokens(doneText) + estimateTextTokens(reuseText) + polishTokensFromDuration(pendingMs);
        polish = tokens > 0 ? estimatePolishCost(tokens, estimateSegmentCount(Math.ceil(tokens / 1.3)), promptTokens, price) : 0;
      } else {
        const queuedList = file.segments.filter((segment) => segment.status === "queued");
        const tokens = queuedList.reduce((sum, segment) => sum + estimateTextTokens(segment.raw), 0);
        polish = tokens > 0 ? estimatePolishCost(tokens, queuedList.length, promptTokens, price) : 0;
      }
    }
    // 只剩潤稿：轉好了、要潤稿、還有沒潤的（價格未知 polish 是 null，也算要跑）
    const willRun = pendingList.length > 0 || reuse !== null || (willPolish && polish !== 0);
    return {
      stt,
      polish,
      hasUnknownPrice: stt === null || polish === null,
      durationMs: pendingMs + (reuse ? reuse.part.endMs - reuse.part.startMs : 0),
      reusedMs: reuse ? reuse.part.endMs - reuse.part.startMs : 0,
      willRun,
    };
  }

  /** 按「開始」會花多少（所有檔案） */
  const estimate = computed<LectureEstimate>(() => {
    const settings = currentSettings();
    let stt: number | null = 0;
    let polish: number | null = 0;
    let fileCount = 0;
    let durationMs = 0;
    let reusedMs = 0;
    let hasUnknownPrice = false;
    for (const file of fileList.value) {
      const item = estimateFile(file, settings);
      if (!item.willRun) continue;
      fileCount += 1;
      durationMs += item.durationMs;
      reusedMs += item.reusedMs;
      hasUnknownPrice ||= item.hasUnknownPrice;
      stt = stt === null || item.stt === null ? null : stt + item.stt;
      polish = polish === null || item.polish === null ? null : polish + item.polish;
    }
    return {
      stt,
      polish: settings.isPolishEnabled ? polish : 0,
      total: (stt ?? 0) + (settings.isPolishEnabled ? polish ?? 0 : 0),
      hasUnknownPrice,
      polishWillThink: settings.isPolishEnabled && willThink(settings.llmModelId),
      fileCount,
      durationMs,
      reusedMs,
    };
  });

  /** 介面每列顯示：這個檔案還要花多少 */
  function fileEstimate(fileId: string): number | null {
    const file = findFile(fileId);
    if (!file) return 0;
    const item = estimateFile(file, currentSettings());
    if (item.stt === null || item.polish === null) return null;
    return item.stt + item.polish;
  }

  /** 這個檔案整份重新潤稿要花多少（結果面板的按鈕顯示） */
  function polishEstimate(fileId: string): number | null {
    const file = findFile(fileId);
    if (!file) return 0;
    const text = buildPolishSource(file.parts);
    if (!text) return 0;
    return estimatePolishCost(
      estimateTextTokens(text),
      splitForPolish(text).length,
      estimatePromptTokens(courseInfo.value, 50),
      tokenPrice(llmModelId.value),
    );
  }

  function modelDisplayName(modelId: string): string {
    const option = [...sttOptionList.value, ...llmOptionList.value].find((item) => item.id === modelId);
    return option?.displayName ?? modelId;
  }

  /** 試聽一次要花多少（語音＋可選的潤稿）；已經試過的部分不算 */
  function previewEstimate(fileId: string): { cost: number | null; isCached: boolean } {
    const file = findFile(fileId);
    const range = file ? previewRange(file) : null;
    if (!file || !range) return { cost: 0, isCached: false };
    const settings = currentSettings();
    const cached = findPreview(file, settings);
    if (cached.full) return { cost: 0, isCached: true };
    const ms = range.endMs - range.startMs;
    const stt = cached.speech ? 0 : estimateSttCost([ms], sttPerHour(settings.sttModelId));
    let polish: number | null = 0;
    if (settings.isPolishEnabled) {
      const tokens = polishTokensFromDuration(ms);
      polish = estimatePolishCost(tokens, 1, estimatePromptTokens(settings.courseInfo, 50), tokenPrice(settings.llmModelId));
    }
    if (stt === null || polish === null) return { cost: null, isCached: false };
    return { cost: stt + polish, isCached: false };
  }

  const spentAll = computed(() => {
    const total = emptySpend();
    for (const file of fileList.value) {
      total.stt += file.spent.stt;
      total.polish += file.spent.polish;
      total.hasUnknownPrice ||= file.spent.hasUnknownPrice;
      total.requestsWithoutUsage += file.spent.requestsWithoutUsage;
    }
    return total;
  });

  /** 預估超過 US$0.5 或價格未知：開始前先確認 */
  const needsCostConfirm = computed(() => needsCostConfirmation(estimate.value.total, estimate.value.hasUnknownPrice));

  const failedPartCount = computed(() =>
    fileList.value.reduce((sum, file) => sum + fileProgress(file).failed, 0),
  );

  const readyFileCount = computed(() => fileList.value.filter((file) => file.status === "ready").length);
  const transcribedFileCount = computed(() => fileList.value.filter((file) => hasTranscript(file)).length);

  // ── 選檔與解碼 ──

  async function pickFiles(): Promise<void> {
    const selected = await open({
      multiple: true,
      directory: false,
      filters: [
        { name: t("forkLecture.audioFilter"), extensions: AUDIO_FILE_EXTENSION_LIST },
        { name: t("forkLecture.allFilesFilter"), extensions: ["*"] },
      ],
    });
    const pathList = Array.isArray(selected) ? selected : typeof selected === "string" ? [selected] : [];
    if (pathList.length > 0) await addFiles(pathList);
  }

  /** 加進清單後一個一個解碼（解碼吃 CPU，不同時跑） */
  async function addFiles(pathList: string[]): Promise<void> {
    const known = new Set(fileList.value.map((file) => file.sourcePath));
    for (const path of pathList) {
      if (!path || known.has(path)) continue;
      known.add(path);
      fileSerial += 1;
      fileList.value.push({
        id: `f${fileSerial}`,
        sourcePath: path,
        name: fileNameOf(path),
        status: "waiting",
        prepareProgress: null,
        prepareError: "",
        prepared: null,
        parts: [],
        transcribeError: "",
        segments: [],
        polishError: "",
        spent: emptySpend(),
        previewPartId: "",
        previewList: [],
        previewError: "",
      });
    }
    await decodeWaiting();
  }

  async function decodeWaiting(): Promise<void> {
    if (isDecoding.value) return;
    isDecoding.value = true;
    try {
      for (;;) {
        const file = fileList.value.find((item) => item.status === "waiting");
        if (!file) break;
        await decodeFile(file);
      }
    } finally {
      isDecoding.value = false;
    }
  }

  async function decodeFile(file: LectureFile): Promise<void> {
    file.status = "decoding";
    file.prepareProgress = null;
    file.prepareError = "";
    const unlisten = await listenToEvent<LecturePrepareProgressPayload>(LECTURE_PREPARE_PROGRESS, (event) => {
      file.prepareProgress = event.payload;
    });
    try {
      const result = await invoke<LecturePrepared>("fork_lecture_prepare", { sourcePath: file.sourcePath });
      if (!findFile(file.id)) {
        // 解碼時被移除了
        await deleteJob(result.jobId);
        return;
      }
      file.prepared = result;
      file.parts = result.chunks.map((chunk) => ({
        id: `${file.id}p${chunk.index}`,
        filePath: chunk.filePath,
        startMs: chunk.startMs,
        endMs: chunk.endMs,
        status: chunk.isSilent ? "skipped" : "queued",
        text: "",
        attempts: 0,
        splitDepth: 0,
        errorMessage: "",
        isFromPreview: false,
      }));
      if (result.chunks.every((chunk) => chunk.isSilent)) {
        file.status = "error";
        file.prepareError = t("forkLecture.errors.allSilent");
      } else {
        file.status = "ready";
      }
    } catch (error) {
      file.status = "error";
      file.prepareError = prepareErrorMessage(error);
    } finally {
      unlisten();
      file.prepareProgress = null;
    }
  }

  /** 解碼中的檔案：取消；其他：從清單移除並刪掉切出來的 WAV */
  async function removeFile(fileId: string): Promise<void> {
    const file = findFile(fileId);
    if (!file || runState.value?.fileId === fileId) return;
    if (file.status === "decoding") {
      await invoke("fork_lecture_cancel_prepare");
    }
    fileList.value = fileList.value.filter((item) => item.id !== fileId);
    if (file.prepared) await deleteJob(file.prepared.jobId);
  }

  async function deleteJob(jobId: string): Promise<void> {
    try {
      await invoke("fork_lecture_delete_job", { jobId });
    } catch {
      // 刪不掉也沒關係：下次選檔時會刪掉 24 小時前的資料夾
    }
  }

  // ── 共用：送語音、切段 ──

  function newRun(settings: RunSettings): Run {
    activeRun?.abort.abort();
    const run: Run = { stopped: false, fatalMessage: "", fatalModelId: "", abort: new AbortController(), settings };
    activeRun = run;
    return run;
  }

  function stop() {
    if (!activeRun) return;
    activeRun.stopped = true;
    activeRun.abort.abort();
  }

  function newPart(id: string, fields: Pick<LecturePart, "filePath" | "startMs" | "endMs" | "status" | "splitDepth">): LecturePart {
    return { id, ...fields, text: "", attempts: 0, errorMessage: "", isFromPreview: false };
  }

  /** 把一段切成兩段放回原位；near 有給就切在那附近（試聽），沒給就切在中間（失敗重送） */
  async function splitPartFile(file: LectureFile, part: LecturePart, nearMs: number | null): Promise<[LecturePart, LecturePart]> {
    const split = await invoke<LectureSplit>("fork_lecture_split_chunk", { filePath: part.filePath, nearMs });
    const halfList = [split.first, split.second].map((chunk, index) =>
      newPart(`${part.id}${index === 0 ? "a" : "b"}`, {
        filePath: chunk.filePath,
        startMs: part.startMs + chunk.startMs,
        endMs: part.startMs + chunk.endMs,
        status: chunk.isSilent ? "skipped" : "queued",
        splitDepth: part.splitDepth + 1,
      }),
    ) as [LecturePart, LecturePart];
    const index = file.parts.findIndex((item) => item.id === part.id);
    if (index >= 0) file.parts.splice(index, 1, ...halfList);
    return halfList;
  }

  async function callStt(filePath: string, modelId: string, termList: string[]): Promise<string> {
    const apiKey = await settingsStore.readApiKeyForRequest(getSttProviderForModel(modelId));
    if (!apiKey) throw new Error("API_KEY_MISSING");
    const result = await invoke<TranscriptionResult>("retranscribe_from_file", {
      filePath,
      apiKey,
      vocabularyTermList: termList.length > 0 ? termList : null,
      modelId,
      language: settingsStore.getWhisperLanguageCode(modelId),
    });
    return applyTranscriptTextTransforms(result.rawText ?? "", getEffectiveTranscriptLocale(settingsStore)).trim();
  }

  async function callPolish(run: Run, raw: string, previousContext: string, systemPrompt: string) {
    const modelId = run.settings.llmModelId;
    const termList = await vocabularyStore.getAiTermList(raw);
    return enhanceText(
      buildLecturePolishInput(raw, { courseInfo: run.settings.courseInfo, termList, previousContext }),
      () => settingsStore.readApiKeyForRequest(getProviderIdForModel(modelId)),
      {
        systemPrompt,
        modelId,
        thinking: "off",
        transcriptLocale: getEffectiveTranscriptLocale(settingsStore),
        maxTokens: getDefaultMaxTokens(getProviderIdForModel(modelId)),
        signal: run.abort.signal,
      },
    );
  }

  function polishSystemPrompt(): string {
    return buildLecturePolishPrompt(scriptRuleFor(getEffectiveTranscriptLocale(settingsStore)));
  }

  function polishErrorText(error: unknown): string {
    return extractErrorMessage(error) === "API Key not configured"
      ? getTranscriptionErrorMessage(new Error("API_KEY_MISSING"))
      : getEnhancementErrorMessage(error);
  }

  // ── 轉錄一個檔案 ──

  /** 送一段；失敗就重試，重試不完或檔案太大就切成兩段放回佇列。回傳要加進佇列前面的新段 */
  async function transcribePart(run: Run, file: LectureFile, id: string, termList: string[]): Promise<string[]> {
    const modelId = run.settings.sttModelId;
    for (;;) {
      const part = file.parts.find((item) => item.id === id);
      if (!part) return [];
      if (run.stopped) {
        part.status = "queued";
        return [];
      }
      part.status = "running";
      try {
        const text = await callStt(part.filePath, modelId, termList);
        // 停止後才回來的結果也留著：這次已經付費
        part.text = text;
        part.status = "done";
        part.errorMessage = "";
        addSttSpend(file, modelId, part.endMs - part.startMs);
        return [];
      } catch (error) {
        const kind = classifySttError(extractErrorMessage(error));
        part.attempts += 1;
        part.errorMessage = getTranscriptionErrorMessage(error);
        if (kind === "fatal") {
          part.status = "failed";
          run.fatalMessage = part.errorMessage;
          run.fatalModelId = modelId;
          run.stopped = true;
          return [];
        }
        const canSplit = part.endMs - part.startMs >= MIN_SPLIT_MS && part.splitDepth < MAX_SPLIT_DEPTH;
        if (kind === "split" || part.attempts >= MAX_ATTEMPTS) {
          if (!canSplit) {
            part.status = "failed";
            return [];
          }
          try {
            const halfList = await splitPartFile(file, part, null);
            return halfList.filter((half) => half.status === "queued").map((half) => half.id);
          } catch (splitError) {
            part.status = "failed";
            part.errorMessage = t("forkLecture.errors.splitFailed", { detail: extractErrorMessage(splitError).slice(0, 200) });
            return [];
          }
        }
        part.status = "queued";
        await sleep(retryDelayMs(part.attempts));
      }
    }
  }

  async function transcribeFile(run: Run, file: LectureFile): Promise<void> {
    file.transcribeError = "";
    const reuse = reusablePreviewPart(file, run.settings);
    if (reuse) {
      reuse.part.text = reuse.result.raw;
      reuse.part.status = "done";
      reuse.part.isFromPreview = true;
    }
    for (const part of file.parts) {
      if (part.status === "failed") {
        part.status = "queued";
        part.attempts = 0;
      }
    }
    const queue = file.parts.filter((part) => part.status === "queued").map((part) => part.id);
    try {
      const termList = await vocabularyStore.getWhisperTermList(settingsStore.isSmartDictionaryEnabled);
      const worker = async () => {
        while (queue.length > 0 && !run.stopped) {
          const id = queue.shift()!;
          const addedList = await transcribePart(run, file, id, termList);
          queue.unshift(...addedList);
        }
      };
      await Promise.all(Array.from({ length: LECTURE_CONCURRENCY }, worker));
    } catch (error) {
      run.fatalMessage = getTranscriptionErrorMessage(error);
      run.fatalModelId = run.settings.sttModelId;
      run.stopped = true;
    } finally {
      for (const part of file.parts) {
        if (part.status === "running") part.status = "queued";
      }
      if (run.fatalMessage) file.transcribeError = run.fatalMessage;
    }
  }

  // ── 潤稿一個檔案 ──

  function newSegment(raw: string): PolishSegment {
    segmentSerial += 1;
    return { id: `s${segmentSerial}`, raw, status: "queued", text: "", attempts: 0, errorMessage: "" };
  }

  async function polishSegment(run: Run, file: LectureFile, id: string, systemPrompt: string): Promise<string[]> {
    for (;;) {
      const segment = file.segments.find((item) => item.id === id);
      if (!segment) return [];
      if (run.stopped) {
        segment.status = "queued";
        return [];
      }
      segment.status = "running";
      try {
        const index = file.segments.findIndex((item) => item.id === id);
        const previousContext = index > 0 ? tailOf(file.segments[index - 1].raw) : "";
        const result = await callPolish(run, segment.raw, previousContext, systemPrompt);
        addPolishSpend(file, run.settings.llmModelId, result.usage);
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
        const kind = classifyPolishError(error, extractErrorMessage(error));
        segment.attempts += 1;
        segment.errorMessage = polishErrorText(error);
        if (kind === "fatal") {
          segment.status = "queued";
          run.fatalMessage = segment.errorMessage;
          run.fatalModelId = run.settings.llmModelId;
          run.stopped = true;
          return [];
        }
        if (kind === "split" || segment.attempts >= POLISH_MAX_ATTEMPTS) {
          if (segment.raw.length >= POLISH_MIN_SPLIT_CHARS) return splitSegment(file, segment);
          segment.status = "fallback";
          return [];
        }
        segment.status = "queued";
        await sleep(retryDelayMs(segment.attempts));
      }
    }
  }

  function splitSegment(file: LectureFile, segment: PolishSegment): string[] {
    const halfList = splitForPolish(segment.raw, Math.ceil(segment.raw.length / 2) + 20).map(newSegment);
    if (halfList.length < 2) {
      segment.status = "fallback";
      return [];
    }
    const index = file.segments.findIndex((item) => item.id === segment.id);
    file.segments.splice(index, 1, ...halfList);
    return halfList.map((half) => half.id);
  }

  async function polishFile(run: Run, file: LectureFile): Promise<void> {
    file.polishError = "";
    const systemPrompt = polishSystemPrompt();
    const queue = file.segments.filter((segment) => segment.status === "queued").map((segment) => segment.id);
    try {
      const worker = async () => {
        while (queue.length > 0 && !run.stopped) {
          const id = queue.shift()!;
          const addedList = await polishSegment(run, file, id, systemPrompt);
          queue.unshift(...addedList);
        }
      };
      await Promise.all(Array.from({ length: LECTURE_CONCURRENCY }, worker));
    } finally {
      for (const segment of file.segments) {
        if (segment.status === "running") segment.status = "queued";
      }
      if (run.fatalMessage) file.polishError = run.fatalMessage;
    }
  }

  function resetSegments(file: LectureFile) {
    file.segments = splitForPolish(buildPolishSource(file.parts)).map(newSegment);
  }

  // ── 整批 ──

  /** 每個檔案依序：送還沒轉好的段 → 全部轉好且要潤稿就潤稿。停止或金鑰錯就整批停下 */
  async function startRun(): Promise<LectureRunSummary | null> {
    if (isRunning.value || isDecoding.value) return null;
    const settings = currentSettings();
    if (!settings.sttModelId) return null;
    const targetList = fileList.value.filter((file) => estimateFile(file, settings).willRun);
    if (targetList.length === 0) return null;
    const run = newRun(settings);
    runError.value = "";
    try {
      for (const [index, file] of targetList.entries()) {
        if (run.stopped) break;
        runState.value = { fileId: file.id, phase: "transcribe", fileNumber: index + 1, fileCount: targetList.length };
        const willTranscribe = hasPendingParts(file) || reusablePreviewPart(file, settings) !== null;
        if (willTranscribe) {
          await transcribeFile(run, file);
          if (run.stopped) break;
        }
        if (!settings.isPolishEnabled || !isTranscriptComplete(file)) continue;
        if (willTranscribe || file.segments.length === 0) resetSegments(file);
        if (!file.segments.some((segment) => segment.status === "queued")) continue;
        runState.value = { fileId: file.id, phase: "polish", fileNumber: index + 1, fileCount: targetList.length };
        await polishFile(run, file);
      }
    } finally {
      runError.value = run.fatalMessage;
      runErrorModelId.value = run.fatalModelId;
      if (activeRun === run) {
        runState.value = null;
        activeRun = null;
      }
    }
    return {
      fileCount: targetList.length,
      doneCount: targetList.filter((file) => isTranscriptComplete(file)).length,
      failedPartCount: targetList.reduce((sum, file) => sum + fileProgress(file).failed, 0),
      stopped: run.stopped && !run.fatalMessage,
      fatalMessage: run.fatalMessage,
    };
  }

  /** 結果面板裡的「重新潤稿」（mode＝restart）或「繼續潤稿」（resume：停止過、或重送保留原文的段） */
  async function polishOne(fileId: string, mode: "restart" | "resume"): Promise<void> {
    const file = findFile(fileId);
    if (!file || isRunning.value || !hasTranscript(file)) return;
    if (mode === "restart" || file.segments.length === 0) {
      resetSegments(file);
    } else {
      for (const segment of file.segments) {
        if (segment.status === "fallback") {
          segment.status = "queued";
          segment.attempts = 0;
        }
      }
    }
    const run = newRun(currentSettings());
    runError.value = "";
    runState.value = { fileId, phase: "polish", fileNumber: 1, fileCount: 1 };
    try {
      await polishFile(run, file);
    } finally {
      runError.value = run.fatalMessage;
      runErrorModelId.value = run.fatalModelId;
      if (activeRun === run) {
        runState.value = null;
        activeRun = null;
      }
    }
  }

  // ── 試聽 ──

  function findPreview(file: LectureFile, settings: RunSettings) {
    const speech = [...file.previewList].reverse().find((item) => item.sttModelId === settings.sttModelId && item.raw !== "");
    const full = speech && [...file.previewList].reverse().find(
      (item) =>
        item.sttModelId === settings.sttModelId &&
        item.raw !== "" &&
        (settings.isPolishEnabled
          ? item.llmModelId === settings.llmModelId && item.courseInfo === settings.courseInfo && item.polished !== ""
          : true),
    );
    return { speech, full };
  }

  /** 切出試聽片段：段太長就在一分半附近切開，之後整批轉錄時沿用切好的兩段 */
  async function ensurePreviewPart(file: LectureFile): Promise<LecturePart | null> {
    const existing = file.parts.find((part) => part.id === file.previewPartId);
    if (existing) return existing;
    if (!file.prepared) return null;
    const index = choosePreviewPartIndex(file.parts, file.prepared.durationMs);
    if (index < 0) return null;
    const candidate = file.parts[index];
    if (candidate.endMs - candidate.startMs <= PREVIEW_MIN_SPLIT_MS) {
      file.previewPartId = candidate.id;
      return candidate;
    }
    const [first] = await splitPartFile(file, candidate, PREVIEW_EXCERPT_MS);
    file.previewPartId = first.id;
    return first;
  }

  /**
   * 用目前的設定試聽一段：同一個語音模型試過就不再送語音，只換潤稿模型也只付潤稿的錢。
   * 結果放進 previewList（新的在最後）。
   */
  async function runPreview(fileId: string): Promise<LecturePreviewResult | null> {
    const file = findFile(fileId);
    if (!file || isRunning.value || !canPreview(file)) return null;
    const settings = currentSettings();
    if (!settings.sttModelId) return null;
    const cached = findPreview(file, settings);
    if (cached.full) return cached.full;
    const run = newRun(settings);
    runError.value = "";
    file.previewError = "";
    runState.value = { fileId, phase: "preview", fileNumber: 1, fileCount: 1 };
    try {
      const part = await ensurePreviewPart(file);
      if (!part) return null;
      let raw = cached.speech?.raw ?? "";
      if (!raw) {
        const termList = await vocabularyStore.getWhisperTermList(settingsStore.isSmartDictionaryEnabled);
        raw = await callStt(part.filePath, settings.sttModelId, termList);
        addSttSpend(file, settings.sttModelId, part.endMs - part.startMs);
      }
      previewSerial += 1;
      const result: LecturePreviewResult = {
        id: `v${previewSerial}`,
        sttModelId: settings.sttModelId,
        llmModelId: settings.isPolishEnabled ? settings.llmModelId : "",
        courseInfo: settings.courseInfo,
        raw,
        polished: "",
        polishError: "",
      };
      if (settings.isPolishEnabled && raw && !run.stopped) {
        try {
          const polished = await callPolish(run, raw, "", polishSystemPrompt());
          addPolishSpend(file, settings.llmModelId, polished.usage);
          const text = polished.isRawFallback ? "" : cleanPolishOutput(polished.text);
          if (text && isPolishLengthPlausible(raw, text)) result.polished = text;
          else result.polishError = t(text ? "forkLecture.polishLengthChanged" : "forkLecture.polishEmpty");
        } catch (error) {
          result.polishError = run.stopped ? "" : polishErrorText(error);
        }
      }
      if (!raw) file.previewError = t("forkLecture.previewEmpty");
      file.previewList.push(result);
      return result;
    } catch (error) {
      file.previewError = run.stopped ? "" : getTranscriptionErrorMessage(error);
      return null;
    } finally {
      if (activeRun === run) {
        runState.value = null;
        activeRun = null;
      }
    }
  }

  // ── 匯出 ──

  async function copyText(fileId: string, kind: "raw" | "polished"): Promise<void> {
    const file = findFile(fileId);
    if (!file) return;
    await invoke("copy_to_clipboard", { text: kind === "raw" ? rawTranscriptOf(file) : polishedTranscriptOf(file) });
  }

  function exportContents(file: LectureFile, kind: "raw" | "polished") {
    const baseName = exportBaseName(file.sourcePath);
    const suffix = t(kind === "raw" ? "forkLecture.exportSuffixRaw" : "forkLecture.exportSuffixPolished");
    const body = kind === "raw" ? rawTranscriptOf(file) : polishedTranscriptOf(file);
    return { fileName: `${baseName}-${suffix}.md`, contents: `# ${baseName}（${suffix}）\n\n${body}\n` };
  }

  /** 回傳存檔的路徑；使用者取消回傳 null */
  async function exportText(fileId: string, kind: "raw" | "polished"): Promise<string | null> {
    const file = findFile(fileId);
    if (!file) return null;
    const { fileName, contents } = exportContents(file, kind);
    const path = await save({ defaultPath: fileName, filters: [{ name: "Markdown", extensions: ["md", "txt"] }] });
    if (!path) return null;
    await invoke("fork_lecture_write_text", { path, contents });
    return path;
  }

  /** 每個有逐字稿的檔案寫潤稿前一份、潤稿完成的再寫潤稿後一份；同名不覆蓋，改成「名稱 (2).md」 */
  async function exportAll(): Promise<{ directory: string; count: number } | null> {
    const directory = await open({ directory: true, multiple: false });
    if (typeof directory !== "string" || !directory) return null;
    let count = 0;
    for (const file of fileList.value) {
      if (!hasTranscript(file)) continue;
      const kindList: ("raw" | "polished")[] = isPolishFinished(file) ? ["raw", "polished"] : ["raw"];
      for (const kind of kindList) {
        const { fileName, contents } = exportContents(file, kind);
        await writeWithoutOverwrite(directory, fileName, contents);
        count += 1;
      }
    }
    return { directory, count };
  }

  async function writeWithoutOverwrite(directory: string, fileName: string, contents: string): Promise<void> {
    for (let attempt = 1; attempt <= EXPORT_NAME_ATTEMPTS; attempt++) {
      try {
        await invoke("fork_lecture_write_text", {
          path: joinPath(directory, numberedFileName(fileName, attempt)),
          contents,
          createNew: true,
        });
        return;
      } catch (error) {
        if (!extractErrorMessage(error).startsWith("LECTURE_EXISTS")) throw error;
      }
    }
    throw new Error(t("forkLecture.errors.tooManySameName", { name: fileName }));
  }

  // ── 清除 ──

  async function clearAll(): Promise<void> {
    if (isRunning.value) return;
    if (isDecoding.value) await invoke("fork_lecture_cancel_prepare");
    const jobIdList = fileList.value.map((file) => file.prepared?.jobId).filter((id): id is string => !!id);
    fileList.value = [];
    runError.value = "";
    for (const jobId of jobIdList) await deleteJob(jobId);
  }

  return {
    fileList,
    isDecoding,
    sttModelId,
    llmModelId,
    isPolishEnabled,
    courseInfo,
    runState,
    runError,
    runErrorModelId,
    isRunning,
    sttOptionList,
    llmOptionList,
    estimate,
    needsCostConfirm,
    spentAll,
    failedPartCount,
    readyFileCount,
    transcribedFileCount,
    findFile,
    fileEstimate,
    previewEstimate,
    polishEstimate,
    modelDisplayName,
    initModels,
    setSttModel,
    setLlmModel,
    setPolishEnabled,
    setCourseInfo,
    pickFiles,
    addFiles,
    removeFile,
    startRun,
    polishOne,
    runPreview,
    stop,
    copyText,
    exportText,
    exportAll,
    clearAll,
  };
});
