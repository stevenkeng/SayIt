import { mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import { createI18n } from "vue-i18n";
import NotchHud from "../../src/components/NotchHud.vue";
import { computeNotchLayout, DEFAULT_HUD_WIDTH, MAX_CAMERA_GAP } from "../../src/lib/notchLayout";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn().mockResolvedValue(vi.fn()),
  emit: vi.fn().mockResolvedValue(undefined),
}));

describe("fork：瀏海版面", () => {
  it("沒有瀏海：維持上游 420 寬、40 空隙", () => {
    expect(computeNotchLayout(null)).toEqual({ hudWidth: 420, cameraGap: 40 });
    expect(computeNotchLayout(undefined)).toEqual({ hudWidth: 420, cameraGap: 40 });
    expect(computeNotchLayout(0)).toEqual({ hudWidth: 420, cameraGap: 40 });
    expect(computeNotchLayout(Number.NaN)).toEqual({ hudWidth: 420, cameraGap: 40 });
  });

  it("16 吋 MacBook Pro：空隙蓋過瀏海，左右兩欄寬度不變", () => {
    const layout = computeNotchLayout(200);
    expect(layout.cameraGap).toBe(224);
    // 兩欄 + 兩側內距 = 420 - 40，與上游相同
    expect(layout.hudWidth - layout.cameraGap).toBe(DEFAULT_HUD_WIDTH - 40);
    // 右欄的起點在瀏海右緣之外
    expect(layout.cameraGap / 2).toBeGreaterThan(200 / 2);
  });

  it("空隙有上限，HUD 不超過 700 寬的視窗", () => {
    const layout = computeNotchLayout(500);
    expect(layout.cameraGap).toBe(MAX_CAMERA_GAP);
    expect(layout.hudWidth).toBeLessThan(700);
  });

  it("NotchHud 依瀏海寬度設定 HUD 寬與空隙", () => {
    const i18n = createI18n({ legacy: false, locale: "zh-TW", messages: { "zh-TW": {} }, missingWarn: false, fallbackWarn: false });
    const wrapper = mount(NotchHud, {
      props: {
        status: "recording", recordingElapsedSeconds: 1, message: "", canRetry: false,
        promptModeLabel: "精簡", modeSwitchLabel: "", isEditMode: false,
        pastedCharacterCount: 0, isRetryInRecordsHintVisible: false, notchWidth: 200,
      },
      global: { plugins: [i18n] },
    });
    const style = wrapper.find(".notch-hud").attributes("style") ?? "";
    expect(style).toContain("width: 604px");
    expect(style).toContain("--notch-camera-gap: 224px");
    expect(wrapper.find(".prompt-mode-badge").text()).toBe("精簡");
  });
});
