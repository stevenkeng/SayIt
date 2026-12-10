// Fork：歷史紀錄「比較模型」的純函式（排程、費用估計、盲測順序、合併相同結果、計票）。
// 狀態與 API 呼叫在 stores/useForkSttCompareStore.ts。

export const MAX_COMPARE_CLIPS = 50;
export const MAX_COMPARE_MODELS = 8;
export const COMPARE_CONCURRENCY = 3;

export type CompareCellStatus = "queued" | "running" | "done" | "failed";
export type CompareWarning = "empty" | "hallucination";

export interface CompareCell {
  status: CompareCellStatus;
  text?: string;
  durationMs?: number;
  warning?: CompareWarning;
  errorMessage?: string;
  errorDetail?: string;
}

export function cellKey(clipId: string, modelId: string): string {
  return `${clipId}|${modelId}`;
}

export interface CompareEstimate {
  requestCount: number;
  /** 價格已知的模型合計（美元） */
  knownCost: number;
  /** 價格未知（每小時 0）的模型數；介面顯示「價格未知」而不是 $0 */
  unknownPriceModelCount: number;
}

export function estimateCompare(
  clipDurationMsList: number[],
  modelIdList: string[],
  costPerHour: (modelId: string) => number,
): CompareEstimate {
  const totalHours = clipDurationMsList.reduce((sum, ms) => sum + Math.max(0, ms), 0) / 3_600_000;
  let knownCost = 0;
  let unknownPriceModelCount = 0;
  for (const modelId of modelIdList) {
    const price = costPerHour(modelId);
    if (price > 0) knownCost += price * totalHours;
    else unknownPriceModelCount += 1;
  }
  return {
    requestCount: clipDurationMsList.length * modelIdList.length,
    knownCost,
    unknownPriceModelCount,
  };
}

/** 固定種子的亂數（mulberry32）：同一段錄音每次打開順序相同 */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function hashText(text: string): number {
  let hash = 2166136261;
  for (const char of text) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/** 盲測：每段錄音各自打亂模型順序，介面用 A、B、C 代替名稱 */
export function blindModelOrder(clipId: string, modelIdList: string[]): string[] {
  const random = seededRandom(hashText(clipId));
  const order = [...modelIdList];
  for (let index = order.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [order[index], order[swap]] = [order[swap], order[index]];
  }
  return order;
}

export interface CompareCard {
  /** 結果相同的模型合成一張卡 */
  modelIdList: string[];
  cell: CompareCell;
}

function normalizeForGrouping(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/** 依顯示順序產生卡片；完成且文字相同的合併，其他（進行中、失敗）各一張 */
export function buildCompareCards(
  orderedModelIdList: string[],
  cellOf: (modelId: string) => CompareCell,
): CompareCard[] {
  const cardList: CompareCard[] = [];
  const cardByText = new Map<string, CompareCard>();
  for (const modelId of orderedModelIdList) {
    const cell = cellOf(modelId);
    if (cell.status === "done" && cell.text !== undefined) {
      const key = normalizeForGrouping(cell.text);
      const existing = cardByText.get(key);
      if (existing) {
        existing.modelIdList.push(modelId);
        continue;
      }
      const card = { modelIdList: [modelId], cell };
      cardByText.set(key, card);
      cardList.push(card);
    } else {
      cardList.push({ modelIdList: [modelId], cell });
    }
  }
  return cardList;
}

/** 計票：每段錄音投給一張卡；卡上每個模型各得一票 */
export function tallyVotes(
  bestByClip: Record<string, string[]>,
  modelIdList: string[],
): Record<string, number> {
  const tally: Record<string, number> = Object.fromEntries(modelIdList.map((id) => [id, 0]));
  for (const winnerList of Object.values(bestByClip)) {
    for (const modelId of winnerList) {
      if (modelId in tally) tally[modelId] += 1;
    }
  }
  return tally;
}

export function letterFor(index: number): string {
  return String.fromCharCode("A".charCodeAt(0) + index);
}
