import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { reactive, ref } from "vue";
import {
  buildCompareCards,
  countRejects,
  estimateCompare,
  shuffled,
} from "../../src/lib/forkModelCompare";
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
  getEffectiveTranscriptLocale: (settings: { selectedTranscriptionLocale: string; selectedLocale: string }) =>
    settings.selectedTranscriptionLocale === "auto" ? settings.selectedLocale : settings.selectedTranscriptionLocale,
}));
vi.mock("../../src/stores/useVocabularyStore", () => ({
  useVocabularyStore: () => ({
    getWhisperTermList: vi.fn().mockResolvedValue(["阿明"]),
    getAiTermList: vi.fn().mockResolvedValue(["阿明"]),
  }),
}));
const enhanceMock = vi.fn();
vi.mock("../../src/lib/enhancer", () => ({
  enhanceWithAnomalyGuard: (...args: unknown[]) => enhanceMock(...args),
}));

const { useForkModelCompareStore } = await import("../../src/stores/useForkModelCompareStore");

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

function cleanupResult(text: string, flags: { wasDrift?: boolean; wasEmptyResponse?: boolean } = {}) {
  return {
    text,
    usage: { promptTokens: 100, completionTokens: 10, totalTokens: 110 },
    wasAnomalous: false,
    wasDrift: flags.wasDrift ?? false,
    wasEmptyResponse: flags.wasEmptyResponse ?? false,
    driftOverlapRatio: 1,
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
const HAIKU = "claude-haiku-5-5";
const QWEN_LLM = "qwen/qwen3.8-27b";

beforeEach(() => {
  setActivePinia(createPinia());
  vi.stubGlobal("localStorage", memoryStorage());
  invokeMock.mockReset();
  enhanceMock.mockReset();
  settingsState = reactive({
    selectedWhisperModelId: WHISPER,
    selectedLlmModelId: QWEN_LLM,
    selectedLlmProviderId: "groq",
    openrouterApiKey: "or-key",
    deepgramApiKey: "",
    openaiApiKey: "",
    anthropicApiKey: "an-key",
    geminiApiKey: "",
    hasGroqApiKey: true,
    llmThinkingLevel: "off",
    promptMode: "minimal",
    getAiPrompt: () => "整理這段文字",
    getAiPromptLocale: () => "zh-TW",
    isSmartDictionaryEnabled: true,
    selectedTranscriptionLocale: "auto",
    selectedLocale: "zh-TW",
    readApiKeyForRequest: vi.fn(async (provider: string) => `${provider}-key`),
    getWhisperLanguageCode: vi.fn((modelId: string) => (modelId.startsWith("deepgram:") ? "zh-TW" : null)),
    saveWhisperModel: vi.fn().mockResolvedValue(undefined),
    saveLlmProvider: vi.fn().mockResolvedValue(undefined),
    saveLlmModel: vi.fn().mockResolvedValue(undefined),
  });
  historyState = reactive({
    transcriptionList: [] as TranscriptionRecord[],
    recordWhisperUsage: vi.fn(),
    recordChatUsage: vi.fn(),
    applyComparedCleanupText: vi.fn(async (record: TranscriptionRecord, processedText: string) => ({
      ok: true,
      record: { ...record, processedText, wasEnhanced: true },
    })),
    applyComparedRawText: vi.fn(async (record: TranscriptionRecord, rawText: string) => ({
      ok: true,
      record: { ...record, rawText },
    })),
    reEnhanceRecord: vi.fn().mockResolvedValue({ ok: true }),
    refreshDashboard: vi.fn().mockResolvedValue(undefined),
  });
});

describe("forkModelCompare helpers", () => {
  it("estimates requests and cost, and counts models with unknown price", () => {
    const estimate = estimateCompare(2, ["a", "b"], (id) => (id === "a" ? 0.2 : null));
    expect(estimate).toEqual({ requestCount: 4, knownCost: 0.2, unknownPriceModelCount: 1 });
  });

  it("shuffles without losing a model", () => {
    const models = ["m1", "m2", "m3", "m4", "m5"];
    expect(shuffled(models, () => 0)).toEqual(["m2", "m3", "m4", "m5", "m1"]);
    expect([...shuffled(models)].sort()).toEqual(models);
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

  it("counts for each model the clips where it was marked bad", () => {
    expect(countRejects({ clip1: ["a", "b"], clip2: ["a"], clip3: [] }, ["a", "b", "c"])).toEqual({ a: 2, b: 1, c: 0 });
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

describe("useForkModelCompareStore: speech models", () => {
  it("skips records without audio or in edit mode, and sorts by time", () => {
    const store = useForkModelCompareStore();
    const { clipList, skip } = store.prepareClips("stt", [
      createRecord({ id: "late", timestamp: 3_000 }),
      createRecord({ id: "early", timestamp: 1_000 }),
      createRecord({ id: "gone", audioFilePath: null }),
      createRecord({ id: "edit", isEditMode: true }),
    ]);
    expect(clipList.map((clip) => clip.id)).toEqual(["early", "late"]);
    expect(skip).toEqual({ unusable: 2, overLimit: 0 });
  });

  it("lists models with key state and price, and preselects the current model the first time", () => {
    const store = useForkModelCompareStore();
    const options = store.modelOptionsFor("stt");
    expect(options.find((option) => option.id === NOVA)?.hasKey).toBe(false);
    expect(options.find((option) => option.id === WHISPER)).toMatchObject({ isCurrent: true, price: { perHour: 0.111 } });
    expect(options.find((option) => option.id === "openrouter:microsoft/mai-transcribe-2.5")?.price).toBeNull();
    expect(store.initialModelSelection("stt")).toEqual([WHISPER]);
  });

  it("remembers custom models and the last choice", async () => {
    const store = useForkModelCompareStore();
    expect(store.addCustomModel("stt", QWEN)).toBe(true);
    expect(store.addCustomModel("stt", "not-prefixed")).toBe(false);
    invokeMock.mockResolvedValue(transcriptionResult("好"));
    const { clipList } = store.prepareClips("stt", [createRecord()]);
    await store.start("stt", clipList, [QWEN, NOVA]);

    setActivePinia(createPinia());
    const next = useForkModelCompareStore();
    expect(next.modelOptionsFor("stt").some((option) => option.id === QWEN && option.isCustom)).toBe(true);
    // Deepgram has no key: it is dropped from the restored choice
    expect(next.initialModelSelection("stt")).toEqual([QWEN]);
    // The two kinds keep separate lists
    expect(next.modelOptionsFor("cleanup").some((option) => option.id === QWEN)).toBe(false);
  });

  it("transcribes each clip with each model, with that model's key and language, and does not change records", async () => {
    invokeMock.mockImplementation(async (_command: string, args: { modelId: string }) =>
      transcriptionResult(args.modelId === QWEN ? "软件开发" : "軟體開發"),
    );
    const store = useForkModelCompareStore();
    const { clipList } = store.prepareClips("stt", [createRecord()]);
    await store.start("stt", clipList, [QWEN, NOVA]);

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
    expect(historyState.recordWhisperUsage).toHaveBeenCalledTimes(2);
    expect(historyState.applyComparedRawText).not.toHaveBeenCalled();
    expect(store.progress).toEqual({ finished: 2, total: 2 });
  });

  it("keeps a failed call in its cell with a readable message", async () => {
    invokeMock.mockRejectedValue("Groq API returned error (400): bad audio");
    const store = useForkModelCompareStore();
    const { clipList } = store.prepareClips("stt", [createRecord()]);
    await store.start("stt", clipList, [QWEN]);
    const cell = store.cellOf("rec-1", QWEN);
    expect(cell.status).toBe("failed");
    expect(cell.errorMessage).toBe("音檔格式無效或錄音資料不完整");
    expect(cell.errorDetail).toContain("bad audio");
  });

  it("stops taking new jobs after stop", async () => {
    const store = useForkModelCompareStore();
    invokeMock.mockImplementation(async () => {
      store.stop();
      return transcriptionResult("好");
    });
    const { clipList } = store.prepareClips(
      "stt",
      Array.from({ length: 6 }, (_, index) => createRecord({ id: `r${index}`, timestamp: index })),
    );
    await store.start("stt", clipList, [QWEN]);
    // 3 workers each finish the job they started
    expect(invokeMock).toHaveBeenCalledTimes(3);
  });

  it("hides names behind letters until reveal, and ranks models by how often they were marked bad", async () => {
    invokeMock.mockImplementation(async (_command: string, args: { modelId: string }) =>
      transcriptionResult(args.modelId === WHISPER ? "版本二" : "版本一"),
    );
    settingsState.deepgramApiKey = "dg";
    const store = useForkModelCompareStore();
    const { clipList } = store.prepareClips("stt", [createRecord()]);
    await store.start("stt", clipList, [QWEN, NOVA, WHISPER]);

    const cards = store.cardListFor("rec-1");
    // Qwen and Nova wrote the same text: one card with two letters
    expect(cards).toHaveLength(2);
    expect(cards.map((card) => store.cardLabel("rec-1", card)).join(" ")).toMatch(/^[ABC]( · [ABC])? [ABC]( · [ABC])?$/);
    const whisperCard = cards.find((card) => card.modelIdList.includes(WHISPER))!;
    store.toggleRejected("rec-1", whisperCard);
    expect(store.isRejected("rec-1", whisperCard)).toBe(true);
    expect(store.markedClipCount).toBe(1);
    store.reveal();
    expect(store.cardLabel("rec-1", whisperCard)).toBe("Whisper Large V3 (Groq)");
    expect(store.summaryList.map((row) => [row.modelId, row.rejects])).toEqual([[QWEN, 0], [NOVA, 0], [WHISPER, 1]]);
    store.toggleRejected("rec-1", whisperCard);
    expect(store.markedClipCount).toBe(0);
  });

  it("shows names at once when only one model runs", async () => {
    invokeMock.mockResolvedValue(transcriptionResult("好"));
    const store = useForkModelCompareStore();
    const { clipList } = store.prepareClips("stt", [createRecord()]);
    await store.start("stt", clipList, [WHISPER]);
    expect(store.isBlind).toBe(false);
  });

  it("applies one result, and cleans up again when the record had cleanup", async () => {
    const record = createRecord({ wasEnhanced: true, processedText: "整理過" });
    historyState.transcriptionList = [record];
    invokeMock.mockResolvedValue(transcriptionResult("新的原文"));
    const store = useForkModelCompareStore();
    const { clipList } = store.prepareClips("stt", [record]);
    await store.start("stt", clipList, [QWEN]);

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
    const store = useForkModelCompareStore();
    const { clipList } = store.prepareClips(
      "stt",
      records.map((record) => ({ ...record, audioFilePath: `/rec/${record.id}.wav` })),
    );
    await store.start("stt", clipList, [QWEN]);
    expect(store.cellOf("r2", QWEN).warning).toBe("empty");

    expect(store.countApplicable(QWEN)).toBe(1);
    expect(await store.applyAll(QWEN)).toBe(1);
    expect(historyState.applyComparedRawText).toHaveBeenCalledTimes(1);
    expect(historyState.reEnhanceRecord).not.toHaveBeenCalled();
  });

  it("sets the chosen model as the app's speech model", async () => {
    invokeMock.mockResolvedValue(transcriptionResult("好"));
    const store = useForkModelCompareStore();
    await store.start("stt", store.prepareClips("stt", [createRecord()]).clipList, [QWEN]);
    await store.setAsMyModel(QWEN);
    expect(settingsState.saveWhisperModel).toHaveBeenCalledWith(QWEN);
  });
});

describe("useForkModelCompareStore: cleanup models", () => {
  it("uses records with a transcript, with or without audio", () => {
    const store = useForkModelCompareStore();
    const { clipList, skip } = store.prepareClips("cleanup", [
      createRecord({ id: "typed", audioFilePath: null }),
      createRecord({ id: "blank", rawText: "  " }),
      createRecord({ id: "edit", isEditMode: true }),
    ]);
    expect(clipList.map((clip) => clip.id)).toEqual(["typed"]);
    expect(skip).toEqual({ unusable: 2, overLimit: 0 });
  });

  it("lists cleanup models with token prices and the current cleanup model", () => {
    const store = useForkModelCompareStore();
    const options = store.modelOptionsFor("cleanup");
    expect(options.find((option) => option.id === HAIKU)).toMatchObject({
      displayName: "Claude Haiku 5.5 (Anthropic)",
      hasKey: true,
      price: { inputPerMillion: 0.1, outputPerMillion: 0.5 },
    });
    expect(options.find((option) => option.id === "gpt-6-luna")?.hasKey).toBe(false);
    expect(store.initialModelSelection("cleanup")).toEqual([QWEN_LLM]);
    expect(store.addCustomModel("cleanup", "deepgram:nova-3")).toBe(false);
  });

  it("estimates the cost from the prompt and the transcript length", () => {
    const store = useForkModelCompareStore();
    const { clipList } = store.prepareClips("cleanup", [createRecord()]);
    // prompt 6 chars + text 4 chars in, 4 chars out
    const expected = (10 * 0.1 + 4 * 0.5) / 1_000_000;
    expect(store.estimate("cleanup", clipList, [HAIKU]).knownCost).toBeCloseTo(expected, 12);
  });

  it("cleans up the saved transcript with each model, with the current prompt, and does not change records", async () => {
    enhanceMock.mockImplementation(async (_text: string, _key: unknown, options: { modelId: string }) =>
      cleanupResult(options.modelId === HAIKU ? "整理一" : "整理二"),
    );
    const store = useForkModelCompareStore();
    const { clipList } = store.prepareClips("cleanup", [createRecord()]);
    await store.start("cleanup", clipList, [HAIKU, QWEN_LLM]);

    expect(enhanceMock).toHaveBeenCalledWith(
      "舊的原文",
      expect.any(Function),
      expect.objectContaining({
        modelId: HAIKU,
        systemPrompt: "整理這段文字",
        vocabularyTermList: ["阿明"],
        transcriptLocale: "zh-TW",
        isRevisedBuiltinPrompt: true,
      }),
    );
    const keyReader = enhanceMock.mock.calls.find((call) => call[2].modelId === HAIKU)![1] as () => Promise<string>;
    expect(await keyReader()).toBe("anthropic-key");
    expect(store.cellOf("rec-1", HAIKU)).toMatchObject({ status: "done", text: "整理一" });
    expect(historyState.recordChatUsage).toHaveBeenCalledTimes(2);
    expect(invokeMock).not.toHaveBeenCalled();
    expect(historyState.applyComparedCleanupText).not.toHaveBeenCalled();
  });

  it("warns when a result may change the meaning or is empty, and does not apply it to all", async () => {
    enhanceMock.mockImplementation(async (_text: string, _key: unknown, options: { modelId: string }) =>
      options.modelId === HAIKU ? cleanupResult("完全不同", { wasDrift: true }) : cleanupResult("舊的原文", { wasEmptyResponse: true }),
    );
    const store = useForkModelCompareStore();
    await store.start("cleanup", store.prepareClips("cleanup", [createRecord()]).clipList, [HAIKU, QWEN_LLM]);
    expect(store.cellOf("rec-1", HAIKU).warning).toBe("changedMeaning");
    expect(store.cellOf("rec-1", QWEN_LLM)).toMatchObject({ text: "", warning: "empty" });
    expect(store.countApplicable(HAIKU)).toBe(0);
  });

  it("applies a cleanup result to the record without a second cleanup", async () => {
    const record = createRecord({ wasEnhanced: true, processedText: "舊的整理" });
    historyState.transcriptionList = [record];
    enhanceMock.mockResolvedValue(cleanupResult("新的整理"));
    const store = useForkModelCompareStore();
    await store.start("cleanup", store.prepareClips("cleanup", [record]).clipList, [HAIKU]);

    await store.apply("rec-1", HAIKU);
    expect(historyState.applyComparedCleanupText).toHaveBeenCalledWith(record, "新的整理", expect.any(Number));
    expect(historyState.applyComparedRawText).not.toHaveBeenCalled();
    expect(historyState.reEnhanceRecord).not.toHaveBeenCalled();
  });

  it("switches the cleanup service before it saves a model of another service", async () => {
    enhanceMock.mockResolvedValue(cleanupResult("好"));
    const store = useForkModelCompareStore();
    await store.start("cleanup", store.prepareClips("cleanup", [createRecord()]).clipList, [HAIKU]);
    await store.setAsMyModel(HAIKU);
    expect(settingsState.saveLlmProvider).toHaveBeenCalledWith("anthropic");
    expect(settingsState.saveLlmModel).toHaveBeenCalledWith(HAIKU);
  });
});
