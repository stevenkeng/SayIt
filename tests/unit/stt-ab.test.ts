import { describe, expect, it } from "vitest";
import path from "node:path";
import {
  blindOrder,
  buildSttRequest,
  deepgramQuery,
  formatWhisperPrompt,
  parseSttResponse,
  pendingJobs,
  redactSecrets,
  removeSpacesBetweenCjk,
  renderReport,
  sttTarget,
  variantKey,
} from "../../scripts/stt-ab/lib.mjs";
import {
  cleanupOnce,
  loadConfig,
  makeKeyReader,
  parseArgs,
  resolveOutDir,
  transcribeOnce,
  wavSeconds,
} from "../../scripts/stt-ab/run.mjs";
import { findLlmModelConfig } from "../../src/lib/modelRegistry";

const FAKE_KEY = "sk-fake-123";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function fakeWav(seconds: number) {
  const byteRate = 32_000;
  const buffer = Buffer.alloc(44 + seconds * byteRate);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(byteRate, 28);
  return buffer;
}

describe("STT requests match the app", () => {
  it("routes by model prefix", () => {
    expect(sttTarget("deepgram:nova-3")).toEqual({ service: "deepgram", apiModel: "nova-3" });
    expect(sttTarget("openrouter:qwen/qwen3-asr-1.7b")).toEqual({
      service: "openrouter",
      apiModel: "qwen/qwen3-asr-1.7b",
    });
    expect(sttTarget("whisper-large-v3")).toEqual({ service: "groq", apiModel: "whisper-large-v3" });
    expect(sttTarget("openrouter:")).toEqual({ service: "groq", apiModel: "openrouter:" });
  });

  it("puts the most important vocabulary last and keeps the byte limit", () => {
    expect(formatWhisperPrompt(["阿明", "Tauri", "Vue"])).toBe("Important Vocabulary: Vue, Tauri, 阿明");
    const prompt = formatWhisperPrompt(["長".repeat(400), "短詞"]);
    expect(prompt).toBe("Important Vocabulary: 短詞");
  });

  it("sends a language or language detection to Deepgram, and keyterms only to nova-3", () => {
    expect(deepgramQuery("nova-3", "zh-TW", ["阿明"])).toEqual([
      ["model", "nova-3"],
      ["smart_format", "true"],
      ["punctuate", "true"],
      ["language", "zh-TW"],
      ["keyterm", "阿明"],
    ]);
    expect(deepgramQuery("nova-2", null, ["阿明"])).toContainEqual(["detect_language", "true"]);
    expect(deepgramQuery("nova-2", null, ["阿明"]).some(([key]) => key === "keyterm")).toBe(false);
    const many = Array.from({ length: 80 }, (_, index) => `詞${index}`);
    expect(deepgramQuery("nova-3", "zh-TW", many).filter(([key]) => key === "keyterm")).toHaveLength(50);
  });

  it("builds a Deepgram request with the WAV as the body", () => {
    const wav = new Uint8Array([1, 2, 3]);
    const { url, init } = buildSttRequest({
      modelId: "deepgram:nova-3",
      wav,
      apiKey: FAKE_KEY,
      language: "zh-TW",
      termList: undefined,
    });
    expect(url).toContain("https://api.deepgram.com/v1/listen?");
    expect(url).toContain("language=zh-TW");
    expect(init.headers).toEqual({ Authorization: `Token ${FAKE_KEY}`, "Content-Type": "audio/wav" });
    expect(init.body).toBe(wav);
  });

  it("builds a multipart request for OpenRouter without a language on auto", () => {
    const { url, init } = buildSttRequest({
      modelId: "openrouter:elevenlabs/scribe-v2",
      wav: new Uint8Array([1]),
      apiKey: FAKE_KEY,
      language: null,
      termList: ["Tauri"],
    });
    expect(url).toBe("https://openrouter.ai/api/v1/audio/transcriptions");
    const form = init.body as FormData;
    expect(form.get("model")).toBe("elevenlabs/scribe-v2");
    expect(form.get("response_format")).toBe("json");
    expect(form.has("language")).toBe(false);
    expect(form.get("prompt")).toBe("Important Vocabulary: Tauri");
  });

  it("removes Deepgram's spaces between Chinese characters only", () => {
    expect(removeSpacesBetweenCjk("今天 天氣 很 好 OK 啦")).toBe("今天天氣很好 OK 啦");
    expect(parseSttResponse("deepgram:nova-3", {
      results: { channels: [{ alternatives: [{ transcript: " 我 用 Vue 寫 " }] }] },
    })).toBe("我用 Vue 寫");
    expect(parseSttResponse("whisper-large-v3", { text: " 你好 " })).toBe("你好");
  });
});

describe("run bookkeeping", () => {
  it("names a variant by model, language and thinking", () => {
    expect(variantKey({ model: "deepgram:nova-3" })).toBe("deepgram:nova-3");
    expect(variantKey({ model: "openrouter:openai/gpt-transcribe", language: "zh" })).toBe(
      "openrouter:openai/gpt-transcribe lang=zh",
    );
    expect(variantKey({ model: "claude-opus-5", thinking: "low" })).toBe("claude-opus-5 thinking=low");
    expect(variantKey({ model: "claude-opus-5", thinking: "off" })).toBe("claude-opus-5");
  });

  it("does not repeat a paid call that already succeeded", () => {
    const done = { clip1: { a: { text: "好" }, b: { error: "500" } } };
    expect(pendingJobs(["clip1", "clip2"], ["a", "b"], done)).toEqual([
      { clipId: "clip1", variant: "b" },
      { clipId: "clip2", variant: "a" },
      { clipId: "clip2", variant: "b" },
    ]);
  });

  it("shuffles each clip the same way every time, and keeps every variant", () => {
    const variants = ["a", "b", "c", "d", "e", "f", "g"];
    const first = blindOrder("01-clip", variants);
    expect(blindOrder("01-clip", variants)).toEqual(first);
    expect([...first].sort()).toEqual(variants);
    expect(blindOrder("02-clip", variants)).not.toEqual(first);
  });

  it("renders a blind report that escapes the transcript text", () => {
    const html = renderReport({
      title: "STT",
      storageKey: "key",
      clips: [{ id: "01", audio: "clips/01.wav", reference: "我想打的字" }],
      variantList: ["model-a", "model-b"],
      results: { "01": { "model-a": { text: "<script>alert(1)</script>", ms: 1200 }, "model-b": { error: "500" } } },
      hint: "提示",
    });
    expect(html).not.toContain("<script>alert(1)");
    expect(html).toContain("&lt;script&gt;alert(1)");
    expect(html).toContain('src="clips/01.wav"');
    expect(html).toContain("我想打的字");
    expect(html).toMatch(/<span class="name" hidden>model-a · 1\.2 秒<\/span>/);
    expect(html).toContain("失敗：500");
  });

  it("removes keys from error text", () => {
    expect(redactSecrets(`bad key ${FAKE_KEY}`, [FAKE_KEY, undefined])).toBe("bad key ***");
  });

  it("refuses an output folder inside the repo", () => {
    const repo = path.resolve(__dirname, "../..");
    expect(() => resolveOutDir(path.join(repo, "out"))).toThrow(/repo 外/);
    expect(() => resolveOutDir(repo)).toThrow(/repo 外/);
    expect(resolveOutDir("/tmp/sayit-ab-test")).toBe("/tmp/sayit-ab-test");
  });

  it("parses the command line", () => {
    expect(parseArgs(["cleanup", "--from", "deepgram:nova-3", "--yes"])).toEqual({
      command: "cleanup",
      flags: { from: "deepgram:nova-3", yes: true },
    });
    expect(() => parseArgs(["stt", "--out"])).toThrow(/後面要有值/);
  });

  it("reads the WAV length from the header", () => {
    expect(wavSeconds(fakeWav(3))).toBe(3);
    expect(wavSeconds(Buffer.from("not a wav"))).toBe(0);
  });

  it("reads a key from the environment first, then from the app's keychain item", () => {
    const calls: string[][] = [];
    const run = (_command: string, args: string[]) => {
      calls.push(args);
      return "keychain-key\n";
    };
    const fromEnv = makeKeyReader({ env: { SAYIT_KEY_OPENROUTER: "env-key" }, platform: "darwin", run });
    expect(fromEnv("openrouter")).toBe("env-key");
    expect(calls).toHaveLength(0);
    const fromKeychain = makeKeyReader({ env: {}, platform: "darwin", run });
    expect(fromKeychain("deepgram")).toBe("keychain-key");
    expect(calls[0]).toEqual([
      "find-generic-password",
      "-s",
      "io.github.stevenkeng.sayit.apikey",
      "-a",
      "deepgram",
      "-w",
    ]);
    expect(makeKeyReader({ env: {}, platform: "linux", run })("groq")).toBeUndefined();
  });

  it("uses cleanup model ids that the app knows", () => {
    const config = loadConfig(undefined);
    for (const entry of config.cleanup) {
      expect(findLlmModelConfig(entry.model), entry.model).toBeDefined();
    }
    expect(config.stt.length).toBeGreaterThan(0);
  });
});

describe("one call, with a fake server", () => {
  it("transcribes with the interface language for Deepgram and converts to Traditional", async () => {
    let calledUrl = "";
    const fetchImpl = async (url: string) => {
      calledUrl = url;
      return jsonResponse({ results: { channels: [{ alternatives: [{ transcript: "软件 开发" }] }] } });
    };
    const result = await transcribeOnce({
      entry: { model: "deepgram:nova-3" },
      wav: new Uint8Array([0]),
      apiKey: FAKE_KEY,
      locale: "zh-TW",
      vocabulary: undefined,
      fetchImpl,
    });
    expect(calledUrl).toContain("language=zh-TW");
    expect(result.text).toBe("軟件開發");
    expect(result.ms).toBeGreaterThanOrEqual(0);
  });

  it("reports an STT error without the key", async () => {
    const fetchImpl = async () => new Response(`invalid key ${FAKE_KEY}`, { status: 401 });
    const result = await transcribeOnce({
      entry: { model: "openrouter:openai/gpt-transcribe" },
      wav: new Uint8Array([0]),
      apiKey: FAKE_KEY,
      locale: "zh-TW",
      vocabulary: undefined,
      fetchImpl,
    });
    expect(result).toEqual({ error: "401 invalid key ***" });
  });

  it("sends the app's cleanup request: Opus 5 with thinking off", async () => {
    let sentBody: Record<string, unknown> = {};
    const fetchImpl = async (_url: string, init: RequestInit) => {
      sentBody = JSON.parse(init.body as string);
      return jsonResponse({
        content: [{ type: "text", text: "<transcript>\n明天下午四點開會\n</transcript>" }],
        stop_reason: "end_turn",
      });
    };
    const result = await cleanupOnce({
      entry: { model: "claude-opus-5" },
      rawText: "明天下午三點開會 不對 四點",
      apiKey: FAKE_KEY,
      locale: "zh-TW",
      vocabulary: ["阿明"],
      customPrompt: undefined,
      fetchImpl,
    });
    expect(result.text).toBe("明天下午四點開會");
    expect(sentBody.thinking).toEqual({ type: "disabled" });
    expect(sentBody.system).toContain("阿明");
    expect(JSON.stringify(sentBody.messages)).toContain("<transcript>");
  });

  it("uses a custom prompt as is, without transcript tags", async () => {
    let sentBody: Record<string, unknown> = {};
    const fetchImpl = async (_url: string, init: RequestInit) => {
      sentBody = JSON.parse(init.body as string);
      return jsonResponse({ choices: [{ message: { content: "好" } }] });
    };
    await cleanupOnce({
      entry: { model: "qwen/qwen3.8-27b" },
      rawText: "原文",
      apiKey: FAKE_KEY,
      locale: "zh-TW",
      vocabulary: undefined,
      customPrompt: "我的指示",
      fetchImpl,
    });
    expect(sentBody.messages).toEqual([
      { role: "system", content: "我的指示" },
      { role: "user", content: "原文" },
    ]);
  });

  it("retries an OpenRouter model that must reason with the minimal level", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl = async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(init.body as string));
      return bodies.length === 1
        ? new Response("reasoning cannot be disabled", { status: 400 })
        : jsonResponse({ choices: [{ message: { content: "結果" } }] });
    };
    const result = await cleanupOnce({
      entry: { model: "openrouter:google/gemini-3.5-flash-lite" },
      rawText: "原文",
      apiKey: FAKE_KEY,
      locale: "zh-TW",
      vocabulary: undefined,
      customPrompt: undefined,
      fetchImpl,
    });
    expect(result.text).toBe("結果");
    expect(bodies[0].reasoning).toEqual({ effort: "none" });
    expect(bodies[1].reasoning).toMatchObject({ effort: "minimal" });
  });
});
