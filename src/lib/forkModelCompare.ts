// Fork：歷史紀錄「比較模型」的純函式（費用估計、盲測順序、合併相同結果、計算「不好」）。
// 狀態與 API 呼叫在 stores/useForkModelCompareStore.ts。

export const MAX_COMPARE_CLIPS = 50;
export const MAX_COMPARE_MODELS = 8;
export const COMPARE_CONCURRENCY = 3;

export type CompareCellStatus = "queued" | "running" | "done" | "failed";
/** hallucination：語音模型疑似亂生文字；changedMeaning：潤稿結果和原文差太多或長度異常 */
export type CompareWarning = "empty" | "hallucination" | "changedMeaning";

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
  /** 價格未知的模型數；介面顯示「價格未知」而不是 $0 */
  unknownPriceModelCount: number;
}

/** costForAllClips：一個模型跑完全部紀錄的費用；null＝價格未知 */
export function estimateCompare(
  clipCount: number,
  modelIdList: string[],
  costForAllClips: (modelId: string) => number | null,
): CompareEstimate {
  let knownCost = 0;
  let unknownPriceModelCount = 0;
  for (const modelId of modelIdList) {
    const cost = costForAllClips(modelId);
    if (cost === null) unknownPriceModelCount += 1;
    else knownCost += cost;
  }
  return { requestCount: clipCount * modelIdList.length, knownCost, unknownPriceModelCount };
}

/** 盲測：打亂模型順序，介面用 A、B、C 代替名稱 */
export function shuffled<T>(list: T[], random: () => number = Math.random): T[] {
  const order = [...list];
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

/** 每個模型被標成「不好」的錄音段數 */
export function countRejects(
  rejectedByClip: Record<string, string[]>,
  modelIdList: string[],
): Record<string, number> {
  const count: Record<string, number> = Object.fromEntries(modelIdList.map((id) => [id, 0]));
  for (const rejectedList of Object.values(rejectedByClip)) {
    for (const modelId of rejectedList) {
      if (modelId in count) count[modelId] += 1;
    }
  }
  return count;
}

export function letterFor(index: number): string {
  return String.fromCharCode("A".charCodeAt(0) + index);
}
