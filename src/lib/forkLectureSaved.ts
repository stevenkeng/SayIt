// Fork：音檔轉錄存到硬碟的格式（App 資料夾 lecture-results/<id>.json，Rust 只負責讀寫）。
// 每轉好一段就存一次，跑到一半也存：重開 App 後只送還沒轉好的段，付過錢的不再付。
// 切段的 WAV 不存（很大）：接續時再讀一次原本的音檔，照這裡記的時間切。
// 第 1 版只有整份轉完的檔案；第 2 版多了 queued 的段與潤稿、每段的試聽文字。
// 改格式時把 SAVED_LECTURE_VERSION 加一，並在 parseSavedLecture 讀舊版：使用者的舊存檔要讀得回來。

export const SAVED_LECTURE_VERSION = 2;

export type SavedPartStatus = "done" | "skipped" | "failed" | "queued";
export type SavedSegmentStatus = "done" | "fallback" | "queued";

/** 試聽時付過錢的文字：整批轉錄用同一個語音模型就直接沿用 */
export interface SavedPreviewText {
  sttModelId: string;
  text: string;
}

export interface SavedLecturePart {
  startMs: number;
  endMs: number;
  status: SavedPartStatus;
  text: string;
  isFromPreview: boolean;
  errorMessage: string;
  errorDetail: string;
  previewTexts: SavedPreviewText[];
}

export interface SavedLectureSegment {
  raw: string;
  status: SavedSegmentStatus;
  text: string;
  errorMessage: string;
}

export interface SavedLectureSpend {
  stt: number;
  polish: number;
  hasUnknownPrice: boolean;
  requestsWithoutUsage: number;
}

export interface SavedLecture {
  version: typeof SAVED_LECTURE_VERSION;
  id: string;
  /** 第一次存的時間（Unix 毫秒）：重開 App 後依這個排序 */
  savedAt: number;
  sourcePath: string;
  name: string;
  durationMs: number;
  isTruncated: boolean;
  parts: SavedLecturePart[];
  /** 還沒開始潤稿就是空的 */
  segments: SavedLectureSegment[];
  spent: SavedLectureSpend;
}

const PART_STATUS_LIST: readonly SavedPartStatus[] = ["done", "skipped", "failed", "queued"];
const SEGMENT_STATUS_LIST: readonly SavedSegmentStatus[] = ["done", "fallback", "queued"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function parsePreviewText(value: unknown): SavedPreviewText | null {
  if (!isRecord(value) || !isString(value.sttModelId) || !isString(value.text)) return null;
  return { sttModelId: value.sttModelId, text: value.text };
}

function parsePart(value: unknown): SavedLecturePart | null {
  if (!isRecord(value)) return null;
  const { startMs, endMs, status, text, isFromPreview, errorMessage, errorDetail } = value;
  if (!isNumber(startMs) || !isNumber(endMs) || !isString(text)) return null;
  if (!isString(status) || !PART_STATUS_LIST.includes(status as SavedPartStatus)) return null;
  if (!isBoolean(isFromPreview) || !isString(errorMessage) || !isString(errorDetail)) return null;
  const previewTexts = parseList(value.previewTexts, parsePreviewText);
  if (!previewTexts) return null;
  return { startMs, endMs, status: status as SavedPartStatus, text, isFromPreview, errorMessage, errorDetail, previewTexts };
}

function parseSegment(value: unknown): SavedLectureSegment | null {
  if (!isRecord(value)) return null;
  const { raw, status, text, errorMessage } = value;
  if (!isString(raw) || !isString(text) || !isString(errorMessage)) return null;
  if (!isString(status) || !SEGMENT_STATUS_LIST.includes(status as SavedSegmentStatus)) return null;
  return { raw, status: status as SavedSegmentStatus, text, errorMessage };
}

function parseSpend(value: unknown): SavedLectureSpend | null {
  if (!isRecord(value)) return null;
  const { stt, polish, hasUnknownPrice, requestsWithoutUsage } = value;
  if (!isNumber(stt) || !isNumber(polish) || !isBoolean(hasUnknownPrice) || !isNumber(requestsWithoutUsage)) return null;
  return { stt, polish, hasUnknownPrice, requestsWithoutUsage };
}

function parseList<T>(value: unknown, parseItem: (item: unknown) => T | null): T[] | null {
  if (!Array.isArray(value)) return null;
  const list: T[] = [];
  for (const item of value) {
    const parsed = parseItem(item);
    if (!parsed) return null;
    list.push(parsed);
  }
  return list;
}

/** 第 1 版的段沒有 previewTexts：補上空的，其他欄位一樣 */
function upgradePart(part: unknown): unknown {
  return isRecord(part) ? { ...part, previewTexts: [] } : part;
}

/** 讀一個存檔；格式不對或版本不認得回傳 null（呼叫端跳過這個檔） */
export function parseSavedLecture(json: string): SavedLecture | null {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  if (!isRecord(value) || (value.version !== 1 && value.version !== SAVED_LECTURE_VERSION)) return null;
  const { id, savedAt, sourcePath, name, durationMs, isTruncated } = value;
  if (!isString(id) || id === "" || !isNumber(savedAt) || !isString(sourcePath) || !isString(name)) return null;
  if (!isNumber(durationMs) || !isBoolean(isTruncated)) return null;
  const savedParts = value.version === 1 && Array.isArray(value.parts) ? value.parts.map(upgradePart) : value.parts;
  const parts = parseList(savedParts, parsePart);
  const segments = parseList(value.segments, parseSegment);
  const spent = parseSpend(value.spent);
  if (!parts || parts.length === 0 || !segments || !spent) return null;
  return { version: SAVED_LECTURE_VERSION, id, savedAt, sourcePath, name, durationMs, isTruncated, parts, segments, spent };
}
