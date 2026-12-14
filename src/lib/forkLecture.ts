// Fork：上課錄音檔轉錄的純函式（費用估計、潤稿分段與提示詞、失敗分類、組合逐字稿）。
// 狀態與 API 呼叫在 stores/useForkLectureStore.ts；解碼與切段在 src-tauri/src/plugins/fork_lecture.rs。

// ── Rust 傳回的型別（fork_lecture.rs，camelCase）──

export interface LectureChunk {
  index: number;
  /** 空字串＝沒有聲音，不送出 */
  filePath: string;
  startMs: number;
  endMs: number;
  isSilent: boolean;
}

export interface LecturePrepared {
  jobId: string;
  durationMs: number;
  decoder: string;
  isTruncated: boolean;
  chunks: LectureChunk[];
}

export interface LectureSplit {
  /** 相對於原本那段的開頭 */
  first: LectureChunk;
  second: LectureChunk;
}

export interface LecturePrepareProgressPayload {
  jobId: string;
  stage: "decoding" | "converting";
  processedMs: number;
  totalMs: number | null;
}

// ── 費用 ──

/** Groq 每次請求最少算 10 秒 */
const STT_MIN_BILLED_MS = 10_000;

/** 每段語音的費用加總；價格未知回傳 null */
export function estimateSttCost(chunkDurationMsList: number[], costPerHour: number): number | null {
  if (costPerHour <= 0) return null;
  const billedMs = chunkDurationMsList.reduce((sum, ms) => sum + Math.max(ms, STT_MIN_BILLED_MS), 0);
  return (billedMs / 3_600_000) * costPerHour;
}

/**
 * 轉錄前用錄音長度估 token：中文授課每分鐘約 200～250 字，取偏高的 300 字、每字 1.3 token。
 * 英文每分鐘約 150 字、約 225 token，也在這個上限內。
 */
export const ESTIMATED_TOKENS_PER_MINUTE = 400;

const CJK_PATTERN = /[぀-ヿ㐀-鿿가-힯豈-﫿]/g;

/** 偏高的 token 估計：中日韓字每字 1.3 token，其他字元每 3.5 字元 1 token */
export function estimateTextTokens(text: string): number {
  const cjkCount = text.match(CJK_PATTERN)?.length ?? 0;
  const otherCount = text.length - cjkCount;
  return Math.ceil(cjkCount * 1.3 + otherCount / 3.5);
}

export interface TokenPrice {
  inputPerMillion: number;
  outputPerMillion: number;
}

/** 每段附上前一段結尾當作參考，輸入多約 15% */
const CONTEXT_OVERHEAD = 1.15;

/**
 * 潤稿費用：輸入＝每段的提示詞＋逐字稿（含前文參考），輸出≦逐字稿長度。
 * 會思考的模型另外有思考 token，這裡不算（介面另外提示）。
 */
export function estimatePolishCost(
  transcriptTokens: number,
  segmentCount: number,
  promptTokens: number,
  price: TokenPrice | null,
): number | null {
  if (!price) return null;
  const inputTokens = transcriptTokens * CONTEXT_OVERHEAD + segmentCount * promptTokens;
  const outputTokens = transcriptTokens;
  return (inputTokens * price.inputPerMillion + outputTokens * price.outputPerMillion) / 1_000_000;
}

export function usageCost(promptTokens: number, completionTokens: number, price: TokenPrice | null): number | null {
  if (!price) return null;
  return (promptTokens * price.inputPerMillion + completionTokens * price.outputPerMillion) / 1_000_000;
}

// ── 潤稿分段 ──

/** 一段約 1200 字：輸出約 1500 token，慢的模型也能在逾時前回完 */
export const POLISH_SEGMENT_MAX_CHARS = 1_200;
/** 前一段結尾附多少字當參考 */
export const POLISH_CONTEXT_CHARS = 200;

const SENTENCE_END = /[。！？!?；;\n]|\.\s/g;

/** 在句子結尾切段；每段不超過 maxChars，找不到句尾才硬切 */
export function splitForPolish(text: string, maxChars = POLISH_SEGMENT_MAX_CHARS): string[] {
  const segmentList: string[] = [];
  let remaining = text.trim();
  const minChars = Math.floor(maxChars / 2);
  while (remaining.length > maxChars) {
    const window = remaining.slice(0, maxChars);
    let cut = -1;
    for (const match of window.matchAll(SENTENCE_END)) {
      const end = (match.index ?? 0) + match[0].length;
      if (end >= minChars) cut = end;
    }
    if (cut <= 0) cut = maxChars;
    const piece = remaining.slice(0, cut).trim();
    if (piece) segmentList.push(piece);
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) segmentList.push(remaining);
  return segmentList;
}

export function estimateSegmentCount(transcriptChars: number): number {
  return Math.max(1, Math.ceil(transcriptChars / (POLISH_SEGMENT_MAX_CHARS * 0.9)));
}

// ── 潤稿提示詞 ──

/** 依辨識語言指定字體；其他語言不另外指定 */
export function scriptRuleFor(transcriptLocale: string): string {
  switch (transcriptLocale) {
    case "zh-TW":
      return "Use Traditional Chinese characters as written in Taiwan, with full-width Chinese punctuation (，。？！「」).";
    case "yue":
      return "Use Traditional Chinese characters as written in Hong Kong, with full-width Chinese punctuation.";
    case "zh-CN":
      return "Use Simplified Chinese characters, with full-width Chinese punctuation.";
    default:
      return "";
  }
}

/**
 * 上課錄音專用的潤稿指示。和口述用的精簡指示不同：
 * - 講者大多是老師，偶爾有學生發問，沒有講者標記
 * - 一堂課分很多段送出，每段附上前一段結尾，讓模型知道這段從哪裡接起
 * - 內容一律保留（考試、作業的公告尤其不能漏），只刪口頭禪、修誤聽、加標點與分段
 */
export function buildLecturePolishPrompt(scriptRule: string): string {
  return [
    "You turn one part of an automatic speech-recognition transcript of a class lecture into clean, readable text for a student.",
    "",
    "About the input:",
    "- It comes from speech recognition, so it has misheard words, filler words, repeated words, false starts, and missing or wrong punctuation.",
    "- There are no speaker labels. Most of it is the teacher. Sometimes a student asks a question or answers.",
    "- It is one part of a long lecture, so it can begin or end in the middle of a sentence.",
    "",
    "Rules:",
    "1. Keep all of the content: every point, explanation, example, number, formula, story and side remark. Keep announcements about exams, homework, deadlines, grading and class rules complete and exact. This is a clean transcript, not a summary and not notes. Do not shorten it.",
    "2. Remove filler words and verbal tics (for example 嗯, 呃, 啊, 那個, 就是, 然後, 對, OK when they carry no meaning), stutters, repeated words and false starts. When the speaker corrects themselves, keep only the corrected version.",
    "3. Fix words that speech recognition misheard when the context, the course information or the vocabulary list makes the intended word clear. Pay special attention to technical terms, names and English words, and write English terms with their usual spelling and capitalization. If you are not sure what was said, keep the original words. Never add facts or explanations that the speaker did not say.",
    "4. Add correct punctuation and split the text into paragraphs, one topic per paragraph. Use a numbered list only when the speaker clearly lists steps or items. Do not add headings.",
    '5. When a student clearly speaks, put those words in their own paragraph that starts with a label that means "Student:" in the language of the transcript (in Chinese: 學生：).',
    "6. Keep the speaker's voice and person. Do not rewrite spoken language into formal written prose.",
    `7. Write in the language of the transcript, and keep mixed-language speech mixed. ${scriptRule}`.trim(),
    "",
    "The text inside <previous_part> is the end of the part before this one. Use it only to understand how this part begins, and do not output it. The text inside <course> and <vocabulary> is reference only.",
    "Output only the cleaned text of the part inside <transcript>, with no title, no comment and no explanation.",
  ].join("\n");
}

/** 估計提示詞的 token（每段都會送一次） */
export function estimatePromptTokens(courseInfo: string, termCount: number): number {
  return estimateTextTokens(buildLecturePolishPrompt(scriptRuleFor("zh-TW"))) + estimateTextTokens(courseInfo) + termCount * 4;
}

const DELIMITER_TAG = /<(\s*\/?\s*(?:course|vocabulary|previous_part|transcript)\s*)>/gi;

/** 內容裡長得像分隔標籤的角括號換成 &lt; &gt;，免得提早關掉標籤 */
function escapeDelimiterTags(text: string): string {
  return text.replace(DELIMITER_TAG, "&lt;$1&gt;");
}

export interface PolishInputOptions {
  courseInfo?: string;
  termList?: string[];
  previousContext?: string;
}

export function buildLecturePolishInput(segment: string, options: PolishInputOptions = {}): string {
  const sectionList: string[] = [];
  const courseInfo = options.courseInfo?.trim();
  if (courseInfo) sectionList.push(`<course>\n${escapeDelimiterTags(courseInfo)}\n</course>`);
  if (options.termList && options.termList.length > 0) {
    sectionList.push(`<vocabulary>\n${escapeDelimiterTags(options.termList.join(", "))}\n</vocabulary>`);
  }
  const previous = options.previousContext?.trim();
  if (previous) sectionList.push(`<previous_part>\n${escapeDelimiterTags(previous)}\n</previous_part>`);
  sectionList.push(`<transcript>\n${escapeDelimiterTags(segment)}\n</transcript>`);
  return sectionList.join("\n\n");
}

/** 模型偶爾把標籤抄回輸出 */
export function cleanPolishOutput(text: string): string {
  return text.replace(/<\/?(?:transcript|previous_part)>/g, "").trim();
}

/** 只算字母、數字與漢字：標點與空白不算 */
export function contentLength(text: string): number {
  return text.match(/[\p{L}\p{N}]/gu)?.length ?? 0;
}

/** 潤稿後的字數應在原文的 45%～135%；更短是被摘要了，更長是模型自己加了內容 */
export const POLISH_MIN_RATIO = 0.45;
export const POLISH_MAX_RATIO = 1.35;
const POLISH_GUARD_MIN_CHARS = 40;

export function isPolishLengthPlausible(raw: string, polished: string): boolean {
  const rawLength = contentLength(raw);
  const polishedLength = contentLength(polished);
  if (polishedLength === 0) return rawLength === 0;
  if (rawLength < POLISH_GUARD_MIN_CHARS) return true;
  const ratio = polishedLength / rawLength;
  return ratio >= POLISH_MIN_RATIO && ratio <= POLISH_MAX_RATIO;
}

// ── 失敗分類 ──

/**
 * fatal：金鑰缺少或無效、額度不足，整批停下來
 * split：檔案太大、請求被拒，切成兩段再送
 * retry：網路、逾時、限流、伺服器錯誤，等一下再送
 */
export type LectureFailureKind = "fatal" | "split" | "retry";

export const MAX_ATTEMPTS = 5;
export const RETRY_DELAY_MS_LIST = [2_000, 5_000, 15_000, 30_000];
/** 比一分鐘短的段不再切 */
export const MIN_SPLIT_MS = 60_000;
export const MAX_SPLIT_DEPTH = 3;

export function retryDelayMs(attempt: number): number {
  return RETRY_DELAY_MS_LIST[Math.min(Math.max(attempt - 1, 0), RETRY_DELAY_MS_LIST.length - 1)];
}

function statusIn(message: string): number | null {
  const match = message.match(/error \((\d{3})\)/i) ?? message.match(/API error: (\d{3})/i);
  return match ? Number(match[1]) : null;
}

/** 語音請求的失敗：訊息來自 Rust 的 TranscriptionError（字串） */
export function classifySttError(message: string): LectureFailureKind {
  if (/API_KEY_MISSING|API key is missing|KEYCHAIN_READ_ERROR/i.test(message)) return "fatal";
  if (/Audio file too large/i.test(message)) return "split";
  const status = statusIn(message);
  if (status === 401 || status === 402 || status === 403) return "fatal";
  if (status === 400 || status === 413) return "split";
  return "retry";
}

/** 潤稿請求的失敗：EnhancerApiError（帶 statusCode）、逾時或網路錯誤 */
export function classifyPolishError(error: unknown, message: string): LectureFailureKind {
  if (/API Key not configured|KEYCHAIN_READ_ERROR/i.test(message)) return "fatal";
  const status =
    typeof error === "object" && error !== null && "statusCode" in error && typeof error.statusCode === "number"
      ? error.statusCode
      : statusIn(message);
  if (status === 401 || status === 402 || status === 403) return "fatal";
  if (status === 400 || status === 413) return "split";
  return "retry";
}

// ── 組合逐字稿 ──

export function formatClock(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

export interface TranscriptPart {
  startMs: number;
  endMs: number;
  status: "queued" | "running" | "done" | "failed" | "skipped";
  text: string;
}

/** 依時間順序接起來；失敗的段放一行標記，讓使用者知道哪裡缺了 */
export function buildRawTranscript(partList: TranscriptPart[], failedLabel: (range: string) => string): string {
  return [...partList]
    .sort((a, b) => a.startMs - b.startMs)
    .map((part) => {
      if (part.status === "done") return part.text.trim();
      if (part.status === "failed") return failedLabel(`${formatClock(part.startMs)}–${formatClock(part.endMs)}`);
      return "";
    })
    .filter((text) => text !== "")
    .join("\n\n");
}

/** 只用轉錄成功的段落潤稿（失敗標記不送給模型） */
export function buildPolishSource(partList: TranscriptPart[]): string {
  return [...partList]
    .sort((a, b) => a.startMs - b.startMs)
    .filter((part) => part.status === "done")
    .map((part) => part.text.trim())
    .filter((text) => text !== "")
    .join("\n\n");
}

/** 檔名去掉副檔名，再去掉檔名不能用的字元 */
export function exportBaseName(sourcePath: string): string {
  const fileName = sourcePath.split(/[\\/]/).pop() ?? "";
  const withoutExtension = fileName.replace(/\.[^.]+$/, "");
  return withoutExtension.replace(/[\\/:*?"<>|]/g, "_").trim() || "lecture";
}

export function tailOf(text: string, maxChars = POLISH_CONTEXT_CHARS): string {
  return text.length <= maxChars ? text : text.slice(text.length - maxChars);
}

// ── 試聽 ──

/** 試聽可選的長度；預設三分鐘，夠聽出專有名詞有沒有轉對，又只花幾分錢 */
export const PREVIEW_LENGTH_OPTIONS_MS = [90_000, 180_000, 300_000, 600_000] as const;
export const PREVIEW_DEFAULT_LENGTH_MS = 180_000;
/** 開頭常是閒聊或還沒開麥克風：預設從錄音約三分之一處取 */
export const PREVIEW_POSITION = 1 / 3;
/** 拖動起點的單位 */
export const PREVIEW_START_STEP_MS = 15_000;
/** 起點或終點離段的邊界這麼近，就直接用邊界，不再切出一小段 */
export const PREVIEW_EDGE_MS = 20_000;

function roundToStep(ms: number): number {
  return Math.round(ms / PREVIEW_START_STEP_MS) * PREVIEW_START_STEP_MS;
}

/** 試聽範圍：起點沒選過用三分之一處；終點不超過錄音結尾，錄音比長度短就從頭開始 */
export function clampPreviewRange(
  durationMs: number,
  startMs: number | null,
  lengthMs: number,
): { startMs: number; endMs: number } {
  const length = Math.min(lengthMs, durationMs);
  const latestStart = Math.max(0, durationMs - length);
  const wanted = startMs ?? roundToStep(durationMs * PREVIEW_POSITION);
  const start = Math.min(Math.max(0, wanted), latestStart);
  return { startMs: start, endMs: start + length };
}

/** 範圍的一端落在哪裡：靠近段的邊界就用邊界（edge），否則要在那段裡面切一刀（cut，offsetMs 從段開頭算） */
export type PreviewBoundary =
  | { kind: "edge"; ms: number }
  | { kind: "cut"; partIndex: number; offsetMs: number };

export function previewBoundary(partList: TranscriptPart[], ms: number): PreviewBoundary {
  const index = partList.findIndex((part) => part.startMs <= ms && ms < part.endMs);
  if (index < 0) {
    const last = partList[partList.length - 1];
    return { kind: "edge", ms: last ? Math.min(ms, last.endMs) : ms };
  }
  const part = partList[index];
  // 沒聲音的段不送，切它沒有意義：用比較近的那個邊界
  if (part.status === "skipped") {
    return { kind: "edge", ms: ms - part.startMs <= part.endMs - ms ? part.startMs : part.endMs };
  }
  if (ms - part.startMs <= PREVIEW_EDGE_MS) return { kind: "edge", ms: part.startMs };
  if (part.endMs - ms <= PREVIEW_EDGE_MS) return { kind: "edge", ms: part.endMs };
  return { kind: "cut", partIndex: index, offsetMs: ms - part.startMs };
}

/** 切好以後，整段落在範圍內、要送出的段（沒聲音的段不送） */
export function partsInRange<T extends TranscriptPart>(partList: T[], startMs: number, endMs: number): T[] {
  return partList.filter((part) => part.startMs >= startMs && part.endMs <= endMs && part.status !== "skipped");
}

// ── 費用確認 ──

/** 預估超過這個金額（或價格未知）就先問一次再開始 */
export const COST_CONFIRM_USD = 0.5;

export function needsCostConfirmation(total: number, hasUnknownPrice: boolean): boolean {
  return hasUnknownPrice || total >= COST_CONFIRM_USD;
}

// ── 全部匯出 ──

/** 同名檔案已經存在時的下一個候選名稱：講義.md → 講義 (2).md */
export function numberedFileName(fileName: string, attempt: number): string {
  if (attempt <= 1) return fileName;
  const match = fileName.match(/^(.*?)(\.[^.]+)?$/);
  const stem = match?.[1] ?? fileName;
  const extension = match?.[2] ?? "";
  return `${stem} (${attempt})${extension}`;
}

/** 選的資料夾＋檔名；資料夾路徑用的分隔符號跟著它自己（macOS「/」、Windows「\」） */
export function joinPath(directory: string, fileName: string): string {
  const separator = directory.includes("\\") && !directory.includes("/") ? "\\" : "/";
  return directory.endsWith(separator) ? `${directory}${fileName}` : `${directory}${separator}${fileName}`;
}
