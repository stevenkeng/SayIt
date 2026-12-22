import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { reactive } from "vue";
import i18n from "../../src/i18n";

// Fork：音檔還在轉錄時，關閉 App 或安裝更新前先問；同意後等送出的段存好才離開
const listeners = new Map<string, () => Promise<void>>();
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, callback: () => Promise<void>) => {
    listeners.set(event, callback);
    return () => listeners.delete(event);
  }),
  emit: vi.fn(),
  emitTo: vi.fn(),
}));

const lecture = reactive({
  isRunning: false,
  setExitGuard: vi.fn(async () => {}),
  stopAndWait: vi.fn(async () => {}),
  quitApp: vi.fn(async () => {}),
});
vi.mock("../../src/stores/useForkLectureStore", () => ({ useForkLectureStore: () => lecture }));

import LectureExitGuard from "../../src/components/fork/LectureExitGuard.vue";

let wrapper: VueWrapper<InstanceType<typeof LectureExitGuard>>;

const dialog = () => document.querySelector('[data-testid="lecture-exit-guard"]');
const button = (name: string) => document.querySelector<HTMLButtonElement>(`[data-testid="lecture-exit-${name}"]`)!;
async function click(name: string) {
  button(name).click();
  await flushPromises();
}
async function requestQuit() {
  void listeners.get("fork:quit-requested")!();
  await flushPromises();
}

beforeEach(async () => {
  lecture.isRunning = false;
  lecture.setExitGuard.mockClear();
  lecture.quitApp.mockClear();
  lecture.stopAndWait.mockReset().mockImplementation(async () => {
    lecture.isRunning = false;
  });
  i18n.global.locale.value = "zh-TW";
  wrapper = mount(LectureExitGuard, { attachTo: document.body, global: { plugins: [i18n] } });
  await flushPromises();
});
afterEach(() => {
  wrapper.unmount();
  document.body.innerHTML = "";
});

describe("LectureExitGuard", () => {
  it("tells Rust when a transcription starts and ends", async () => {
    expect(lecture.setExitGuard).toHaveBeenLastCalledWith(false);
    lecture.isRunning = true;
    await flushPromises();
    expect(lecture.setExitGuard).toHaveBeenLastCalledWith(true);
    lecture.isRunning = false;
    await flushPromises();
    expect(lecture.setExitGuard).toHaveBeenLastCalledWith(false);
  });

  it("does not ask when nothing runs", async () => {
    expect(await wrapper.vm.confirm("update")).toBe(true);
    expect(dialog()).toBeNull();
  });

  it("keeps the app open and the transcription running when the user chooses that", async () => {
    lecture.isRunning = true;
    await requestQuit();
    expect(dialog()!.textContent).toContain("音檔還沒轉完，要關閉嗎？");
    await click("keep");
    expect(dialog()).toBeNull();
    expect(lecture.stopAndWait).not.toHaveBeenCalled();
    expect(lecture.quitApp).not.toHaveBeenCalled();
  });

  it("stops, waits for the parts that were sent, and only then quits", async () => {
    let finish = () => {};
    lecture.stopAndWait.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    lecture.isRunning = true;
    await requestQuit();
    await click("stop");
    expect(dialog()!.textContent).toContain("正在存檔");
    expect(lecture.quitApp).not.toHaveBeenCalled();
    // 等的時候又按一次 ⌘Q：不會重新問
    await requestQuit();
    expect(dialog()!.textContent).toContain("正在存檔");
    finish();
    await flushPromises();
    expect(lecture.quitApp).toHaveBeenCalledTimes(1);
  });

  it("quits at once when the user does not want to wait", async () => {
    lecture.stopAndWait.mockImplementation(() => new Promise<void>(() => {}));
    lecture.isRunning = true;
    await requestQuit();
    await click("stop");
    await click("now");
    expect(lecture.quitApp).toHaveBeenCalledTimes(1);
    expect(lecture.setExitGuard).toHaveBeenLastCalledWith(false);
  });

  it("asks before an update with its own wording, and answers the caller", async () => {
    lecture.isRunning = true;
    const refused = wrapper.vm.confirm("update");
    await flushPromises();
    expect(dialog()!.textContent).toContain("要現在更新嗎？");
    await click("keep");
    expect(await refused).toBe(false);
    const accepted = wrapper.vm.confirm("update");
    await flushPromises();
    await click("stop");
    expect(await accepted).toBe(true);
    expect(lecture.quitApp).not.toHaveBeenCalled();
  });
});
