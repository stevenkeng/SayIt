// 音檔轉錄頁的顯示格式：時間、金額、模型價格。頁面、試聽對話框、結果面板共用。
import { useI18n } from "vue-i18n";
import type { CompareModelPrice } from "../stores/useForkModelCompareStore";

export function useLectureFormat() {
  const { t } = useI18n();

  function clock(ms: number): string {
    const totalSeconds = Math.floor(ms / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    const pad = (value: number) => String(value).padStart(2, "0");
    return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
  }

  /** null＝價格未知；小於一美分顯示「< US$0.01」，不顯示成 0 */
  function money(cost: number | null): string {
    if (cost === null) return t("forkCompare.priceUnknown");
    if (cost === 0) return "US$0";
    return cost < 0.01 ? "< US$0.01" : `US$${cost.toFixed(2)}`;
  }

  function unitPrice(price: number): string {
    return price < 0.01 ? "0.01" : price.toFixed(2);
  }

  function priceText(price: CompareModelPrice | null): string {
    if (!price) return t("forkCompare.priceUnknown");
    if ("perHour" in price) return t("forkCompare.perHour", { price: unitPrice(price.perHour) });
    return t("forkCompare.perMillionTokens", {
      input: unitPrice(price.inputPerMillion),
      output: unitPrice(price.outputPerMillion),
    });
  }

  return { clock, money, priceText };
}
