export type HudStatus =
  | "idle"
  | "recording"
  | "transcribing"
  | "enhancing"
  | "editing"
  | "success"
  | "error"
  | "cancelled";

export interface HudState {
  status: HudStatus;
  message: string;
}

export type TriggerMode = "hold" | "toggle";

export interface HudTargetPosition {
  x: number;
  y: number;
  monitorKey: string;
  /** Fork：該螢幕的瀏海寬度（pt）；沒有瀏海或非 macOS 為 null */
  notchWidth?: number | null;
}
