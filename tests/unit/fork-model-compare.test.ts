import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { reactive, ref } from "vue";
import {
  blindModelOrder,
  buildCompareCards,
  estimateCompare,
  tallyVotes,
} from "../../src/lib/forkSttCompare";
import { useForkRecordMultiSelect } from "../../src/composables/useForkRecordMultiSelect";
import type { TranscriptionRecord } from "../../src/types/transcription";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));
vi.mock("../../src/lib/sentry", () => ({ captureError: vi.fn() }));

let settingsState: Record<string, unknown>;
let historyState: Record<string, unknown>;
vi.mock("../../src/stores/useSettingsStore", () => ({
  useSettingsStore: () => settingsState,
}));
vi.mock("../../src/stores/useHistoryStore", () => ({
  useHistoryStore: () => historyState,
}));
vi.mock("../../src/stores/useVocabularyStore", () => ({
  useVocabularyStore: () => ({ getWhisperTermList: vi.fn().mockResolvedValue(["阿明"]) }),
}));

const { useForkSttCompareStore } = await import("../../src/stores/useForkSttCompareStore");

function createRecord(overrides: Partial<TranscriptionRecord> = {}): TranscriptionRecord {
  return {
    id: "rec-1",
    timestamp: 1_000,
    rawText: "舊的原文",
    processedText: null,
    recordingDurationMs: 4_000,
    transcriptionDurationMs: 300,
    enhancementDurationMs: null,
    charCount: 4,
    triggerMode: "hold",
    wasEnhanced: false,
    wasModified: null,
    createdAt: "",
    audioFilePath: "/rec/rec-1.wav",
    status: "success",
    isEditMode: false,
    editSourceText: null,
    ...overrides,
  };
}

function transcriptionResult(rawText: string) {
  return {
    rawText,
    sentAudioDurationMs: 4_000,
    transcriptionDurationMs: 850,
    noSpeechProbability: 0.01,
    peakEnergyLevel: 0.6,
    rmsEnergyLevel: 0.12,
  };
}

// Node 26 有自己的 localStorage（沒給檔案時是 undefined），會蓋掉 jsdom 的；測試自備一份
function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key: string) => data.get(key) ?? null,
    key: (index: number) => [...data.keys()][index] ?? null,
    removeItem: (key: string) => {
      data.delete(key);
    },
    setItem: (key: string, value: string) => {
      data.set(key, String(value));
    },
  };
}

const QWEN = "openrouter:qwen/qwen3-asr-1.7b";
const NOVA = "deepgram:nova-3";
const WHISPER = "whisper-large-v3";

beforeEach(() => {
  setActivePinia(createPinia());
  vi.stubGlobal("localStorage", memoryStorage());
  invokeMock.mockReset();
  settingsState = reactive({
    selectedWhisperModelId: WHISPER,
    openrouterApiKey: "or-key",
    deepgramApiKey: "",
    hasGroqApiKey: true,
    isSmartDictionaryEnabled: true,
    selectedTranscriptionLocale: "auto",
    selectedLocale: "zh-TW",
    readApiKeyForRequest: vi.fn(async (provider: string) => `${provider}-key`),
    getWhisperLanguageCode: vi.fn((modelId: string) => (modelId.startsWith("deepgram:") ? "zh-TW" : null)),
    saveWhisperModel: vi.fn().mockResolvedValue(undefined),
  });
  historyState = reactive({
    transcriptionList: [] as TranscriptionRecord[],
    addApiUsage: vi.fn().mockResolvedValue(undefined),
    applyComparedRawText: vi.fn(async (record: TranscriptionRecord, rawText: string) => ({
      ok: true,
      record: { ...record, rawText },
    })),
    reEnhanceRecord: vi.fn().mockResolvedValue({ ok: true }),
    refreshDashboard: vi.fn().mockResolvedValue(undefined),
  });
});

describe("forkSttCompare helpers", () => {
  it("estimates requests and cost, and counts models with unknown price", () => {
    const estimate = estimateCompare([1_800_000, 1_800_000], ["a", "b"], (id) => (id === "a" ? 0.2 : 0));
    expect(estimate.requestCount).toBe(4);
    expect(estimate.knownCost).toBeCloseTo(0.2);
    expect(estimate.unknownPriceModelCount).toBe(1);
  });

  it("shuffles models per clip the same way every time", () => {
    const models = ["m1", "m2", "m3", "m4", "m5"];
    const first = blindModelOrder("clip-1", models);
    expect(blindModelOrder("clip-1", models)).toEqual(first);
    expect([...first].sort()).toEqual(models);
  });

  it("merges identical finished texts into one card", () => {
    const cells: Record<string, { status: "done" | "failed"; text?: string }> = {
      a: { status: "done", text: "今天 開會" },
      b: { status: "done", text: "今天  開會 " },
      c: { status: "failed" },
      d: { status: "done", text: "今天開會" },
    };
    const cards = buildCompareCards(["a", "b", "c", "d"], (id) => cells[id]);
    expect(cards.map((card) => card.modelIdList)).toEqual([["a", "b"], ["c"], ["d"]]);
  });

  it("gives one vote to each model on the chosen card", () => {
    expect(tallyVotes({ clip1: ["a", "b"], clip2: ["a"] }, ["a", "b", "c"])).toEqual({ a: 2, b: 1, c: 0 });
  });
});

describe("useForkRecordMultiSelect", () => {
  const event = (keys: Partial<{ metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }> = {}) => ({
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    ...keys,
  });

  it("adds the current row on the first Cmd-click, and toggles after that", () => {
    const multi = useForkRecordMultiSelect(ref(["a", "b", "c"]));
    expect(multi.handleClick("c", event({ metaKey: true }), "a")).toBe(true);
    expect(multi.selectedIdList.value).toEqual(["a", "c"]);
    multi.handleClick("a", event({ ctrlKey: true }), "c");
    expect(multi.selectedIdList.value).toEqual(["c"]);
    expect(multi.isMulti.value).toBe(false);
  });

  it("selects a range from the anchor with Shift-click", () => {
    const multi = useForkRecordMultiSelect(ref(["a", "b", "c", "d"]));
    multi.handleClick("b", event(), null);
    multi.handleClick("d", event({ shiftKey: true }), "b");
    expect(multi.selectedIdList.value).toEqual(["b", "c", "d"]);
    multi.handleClick("a", event({ shiftKey: true }), "d");
    expect(multi.selectedIdList.value).toEqual(["a", "b"]);
  });

  it("drops ids that left the list", () => {
    const ids = ref(["a", "b", "c"]);
    const multi = useForkRecordMultiSelect(ids);
    multi.handleClick("c", event({ shiftKey: true }), "a");
    ids.value = ["a", "c"];
    expect(multi.selectedIdList.value).toEqual(["a", "c"]);
  });
});

describe("useForkSttCompareStore", () => {
  it("skips records without audio or in edit mode, and sorts by time", () => {
    const store = useForkSttCompareStore();
    const { clipList, skip } = store.prepareClips([
      createRecord({ id: "late", timestamp: 3_000 }),
      createRecord({ id: "early", timestamp: 1_000 }),
      createRecord({ id: "gone", audioFilePath: null }),
      createRecord({ id: "edit", isEditMode: true }),
    ]);
    expect(clipList.map((clip) => clip.id)).toEqual(["early", "late"]);
    expect(skip).toEqual({ noAudio: 1, editMode: 1, overLimit: 0 });
  });

  it("lists models with key state, and preselects the current model the first time", () => {
    const store = useForkSttCompareStore();
    const nova = store.modelOptionList.find((option) => option.id === NOVA);
    expect(nova?.hasKey).toBe(false);
    expect(store.modelOptionList.find((option) => option.id === WHISPER)?.isCurrent).toBe(true);
    expect(store.initialModelSelection()).toEqual([WHISPER]);
  });

  it("remembers custom models and the last choice", async () => {
    const store = useForkSttCompareStore();
    expect(store.addCustomModel(QWEN)).toBe(QWEN);
    expect(store.addCustomModel("not-prefixed")).toBeNull();
    invokeMock.mockResolvedValue(transcriptionResult("好"));
    const { clipList } = store.prepareClips([createRecord()]);
    await store.start(clipList, [QWEN, NOVA], true);

    setActivePinia(createPinia());
    const next = useForkSttCompareStore();
    expect(next.modelOptionList.some((option) => option.id === QWEN && option.isCustom)).toBe(true);
    // Deepgram has no key: it is dropped from the restored choice
    expect(next.initialModelSelection()).toEqual([QWEN]);
  });

  it("transcribes each clip with each model, with that model's key and language, and does not change records", async () => {
    invokeMock.mockImplementation(async (_command: string, args: { modelId: string }) =>
      transcriptionResult(args.modelId === QWEN ? "软件开发" : "軟體開發"),
    );
    const store = useForkSttCompareStore();
    const { clipList } = store.prepareClips([createRecord()]);
    await store.start(clipList, [QWEN, NOVA], false);

    expect(invokeMock).toHaveBeenCalledWith("retranscribe_from_file", {
      filePath: "/rec/rec-1.wav",
      apiKey: "openrouter-key",
      vocabularyTermList: ["阿明"],
      modelId: QWEN,
      language: null,
    });
    expect(invokeMock).toHaveBeenCalledWith(
      "retranscribe_from_file",
      expect.objectContaining({ modelId: NOVA, apiKey: "deepgram-key", language: "zh-TW" }),
    );
    expect(store.cellOf("rec-1", QWEN)).toMatchObject({ status: "done", text: "軟件開發", durationMs: 850 });
    expect(historyState.addApiUsage).toHaveBeenCalledTimes(2);
    expect(historyState.applyComparedRawText).not.toHaveBeenCalled();
    expect(store.progress).toEqual({ finished: 2, total: 2 });
  });

  it("keeps a failed call in its cell with a readable message", async () => {
    invokeMock.mockRejectedValue("Groq API returned error (400): bad audio");
    const store = useForkSttCompareStore();
    const { clipList } = store.prepareClips([createRecord()]);
    await store.start(clipList, [QWEN], false);
    const cell = store.cellOf("rec-1", QWEN);
    expect(cell.status).toBe("failed");
    expect(cell.errorMessage).toBe("音檔格式無效或錄音資料不完整");
    expect(cell.errorDetail).toContain("bad audio");
  });

  it("stops taking new jobs after stop", async () => {
    const store = useForkSttCompareStore();
    invokeMock.mockImplementation(async () => {
      store.stop();
      return transcriptionResult("好");
    });
    const { clipList } = store.prepareClips(
      Array.from({ length: 6 }, (_, index) => createRecord({ id: `r${index}`, timestamp: index })),
    );
    await store.start(clipList, [QWEN], false);
    // 3 workers each finish the job they started
    expect(invokeMock).toHaveBeenCalledTimes(3);
  });

  it("hides names behind letters until reveal, and counts votes", async () => {
    invokeMock.mockImplementation(async (_command: string, args: { modelId: string }) =>
      transcriptionResult(args.modelId === QWEN ? "版本一" : "版本二"),
    );
    settingsState.deepgramApiKey = "dg";
    const store = useForkSttCompareStore();
    const { clipList } = store.prepareClips([createRecord()]);
    await store.start(clipList, [QWEN, NOVA], true);

    const cards = store.cardListFor("rec-1");
    expect(cards.map((card) => store.cardLabel("rec-1", card)).sort()).toEqual(["A", "B"]);
    const qwenCard = cards.find((card) => card.modelIdList.includes(QWEN))!;
    store.toggleBest("rec-1", qwenCard);
    expect(store.isBest("rec-1", qwenCard)).toBe(true);
    store.reveal();
    expect(store.cardLabel("rec-1", qwenCard)).toBe("qwen/qwen3-asr-1.7b (OpenRouter)");
    expect(store.summaryList[0]).toMatchObject({ modelId: QWEN, votes: 1 });
  });

  it("applies one result, and cleans up again when the record had cleanup", async () => {
    const record = createRecord({ wasEnhanced: true, processedText: "整理過" });
    historyState.transcriptionList = [record];
    invokeMock.mockResolvedValue(transcriptionResult("新的原文"));
    const store = useForkSttCompareStore();
    const { clipList } = store.prepareClips([record]);
    await store.start(clipList, [QWEN], false);

    await store.apply("rec-1", QWEN);
    expect(historyState.applyComparedRawText).toHaveBeenCalledWith(record, "新的原文", 850);
    expect(historyState.reEnhanceRecord).toHaveBeenCalledWith(expect.objectContaining({ rawText: "新的原文" }));
    expect(store.appliedModelByClip).toEqual({ "rec-1": QWEN });
  });

  it("applies a model to all clips, and skips empty results", async () => {
    const records = [createRecord({ id: "r1" }), createRecord({ id: "r2", timestamp: 2_000 })];
    historyState.transcriptionList = records;
    invokeMock.mockImplementation(async (_command: string, args: { filePath: string }) =>
      transcriptionResult(args.filePath === "/rec/r2.wav" ? "" : "有字"),
    );
    const store = useForkSttCompareStore();
    const { clipList } = store.prepareClips(
      records.map((record) => ({ ...record, audioFilePath: `/rec/${record.id}.wav` })),
    );
    await store.start(clipList, [QWEN], false);
    expect(store.cellOf("r2", QWEN).warning).toBe("empty");

    expect(store.countApplicable(QWEN)).toBe(1);
    expect(await store.applyAll(QWEN)).toBe(1);
    expect(historyState.applyComparedRawText).toHaveBeenCalledTimes(1);
    expect(historyState.reEnhanceRecord).not.toHaveBeenCalled();
  });

  it("sets the chosen model as the app's speech model", async () => {
    const store = useForkSttCompareStore();
    await store.setAsMyModel(QWEN);
    expect(settingsState.saveWhisperModel).toHaveBeenCalledWith(QWEN);
  });
});
