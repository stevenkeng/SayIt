// Fork：依實際瀏海寬度排 HUD。上游固定 420px 寬、中間只留 40px，
// 16 吋 MacBook Pro 的瀏海約 180–240pt，右欄的模式標籤會被蓋住。

/** 上游的 HUD 寬度與中間空隙（沒有瀏海的螢幕維持原樣） */
export const DEFAULT_HUD_WIDTH = 420;
export const DEFAULT_CAMERA_GAP = 40;
/** 瀏海兩側各留的空間 */
export const NOTCH_SIDE_MARGIN = 12;
/** 空隙上限：HUD 最寬 680，要小於 HUD 視窗寬度 700（src-tauri HUD_WINDOW_WIDTH_LOGICAL） */
export const MAX_CAMERA_GAP = 300;

export interface NotchLayout {
  hudWidth: number;
  cameraGap: number;
}

export function computeNotchLayout(notchWidth: number | null | undefined): NotchLayout {
  if (typeof notchWidth !== "number" || !Number.isFinite(notchWidth) || notchWidth <= 0) {
    return { hudWidth: DEFAULT_HUD_WIDTH, cameraGap: DEFAULT_CAMERA_GAP };
  }
  const wanted = Math.ceil(notchWidth) + 2 * NOTCH_SIDE_MARGIN;
  const cameraGap = Math.min(Math.max(DEFAULT_CAMERA_GAP, wanted), MAX_CAMERA_GAP);
  return { hudWidth: DEFAULT_HUD_WIDTH - DEFAULT_CAMERA_GAP + cameraGap, cameraGap };
}
