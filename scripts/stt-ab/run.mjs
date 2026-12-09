// Fork：用同一批錄音比較 STT 模型與潤稿模型，產生盲測報告。用法見 FORK.md「比較 STT 與潤稿模型」。
// 潤稿請求用 App 自己的程式組（enhanceMessages.ts、llmProvider.ts），測到的就是 App 送出的內容。
import "./ts-resolve.mjs";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  KEYCHAIN_SERVICE,
  buildSttRequest,
  defaultSttLanguage,
  keyAccountForSttModel,
  parseSttResponse,
  pendingJobs,
  redactSecrets,
  renderReport,
  variantKey,
} from "./lib.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");
const APP_RECORDINGS_DIR = path.join(
  os.homedir(),
  "Library/Application Support/io.github.stevenkeng.sayit/recordings",
);
const STT_TIMEOUT_MS = 120_000;
const LLM_TIMEOUT_MS = 90_000;
const CONCURRENCY = 3;
/** 小於 1 秒的錄音（16 kHz 單聲道 16 位元）多半是誤觸 */
const MIN_CLIP_BYTES = 32_000;

const USAGE = `用法：node scripts/stt-ab/run.mjs <步驟> [選項]

步驟：
  clips --latest N        從 App 的錄音資料夾複製最新的 N 段到 <out>/clips
  clips --input <資料夾>   改從這個資料夾複製 .wav（同名 .txt 會一起複製，當作標準答案）
  stt                     每段錄音送給每個 STT 模型，產生 <out>/stt-report.html
  cleanup --from "<STT 名稱>"
                          用這個 STT 模型的結果，送給每個潤稿模型，產生 <out>/cleanup-report-*.html

選項：
  --out <資料夾>     結果放這裡（預設 ~/sayit-ab，必須在 repo 外）
  --config <檔案>    要比較的模型（預設 scripts/stt-ab/models.json）
  --vocab <檔案>     字典，一行一個詞；STT 和潤稿都會用到
  --prompt <檔案>    自訂潤稿指示；不給就用 App 內建的精簡模式指示
  --locale <代碼>    介面語言（預設 zh-TW）
  --yes              真的送出付費請求；沒有這個只列出會送幾次

金鑰：先找環境變數 SAYIT_KEY_<服務>（例如 SAYIT_KEY_OPENROUTER），沒有就讀 App 存在鑰匙圈的金鑰；
macOS 會跳出視窗問能不能讀，輸入登入密碼後按「允許」。`;

export function parseArgs(argv) {
  const options = { command: argv[0], flags: {} };
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) throw new Error(`看不懂的參數：${arg}`);
    const name = arg.slice(2);
    if (name === "yes") {
      options.flags.yes = true;
    } else {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`--${name} 後面要有值`);
      options.flags[name] = value;
      index += 1;
    }
  }
  return options;
}

export function resolveOutDir(value) {
  const out = path.resolve((value ?? "~/sayit-ab").replace(/^~(?=$|\/)/, os.homedir()));
  const relative = path.relative(REPO, out);
  if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
    throw new Error("--out 必須在 repo 外：結果含有你的錄音和文字，不能被 commit");
  }
  return out;
}

function readResults(outDir) {
  const file = path.join(outDir, "results.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { stt: {}, cleanup: {} };
}

function writeResults(outDir, results) {
  const file = path.join(outDir, "results.json");
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(results, null, 2));
  fs.renameSync(`${file}.tmp`, file);
}

export function listClips(outDir) {
  const clipsDir = path.join(outDir, "clips");
  if (!fs.existsSync(clipsDir)) return [];
  return fs
    .readdirSync(clipsDir)
    .filter((name) => name.toLowerCase().endsWith(".wav"))
    .sort()
    .map((name) => {
      const id = name.replace(/\.wav$/i, "");
      const referenceFile = path.join(clipsDir, `${id}.txt`);
      return {
        id,
        file: path.join(clipsDir, name),
        audio: `clips/${name}`,
        reference: fs.existsSync(referenceFile) ? fs.readFileSync(referenceFile, "utf8").trim() : undefined,
      };
    });
}

/** WAV 的秒數：資料大小除以每秒位元組數（標頭第 28 位元組） */
export function wavSeconds(buffer) {
  if (buffer.length < 44 || buffer.toString("ascii", 0, 4) !== "RIFF") return 0;
  const byteRate = buffer.readUInt32LE(28);
  return byteRate > 0 ? (buffer.length - 44) / byteRate : 0;
}

function copyClips(outDir, flags) {
  const clipsDir = path.join(outDir, "clips");
  fs.mkdirSync(clipsDir, { recursive: true });
  let sourceList;
  if (flags.latest) {
    if (!fs.existsSync(APP_RECORDINGS_DIR)) throw new Error(`找不到 App 的錄音資料夾：${APP_RECORDINGS_DIR}`);
    const count = Number(flags.latest);
    if (!Number.isInteger(count) || count < 1) throw new Error("--latest 要是正整數");
    sourceList = fs
      .readdirSync(APP_RECORDINGS_DIR)
      .filter((name) => name.endsWith(".wav"))
      .map((name) => path.join(APP_RECORDINGS_DIR, name))
      .filter((file) => fs.statSync(file).size >= MIN_CLIP_BYTES)
      .sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs)
      .slice(-count)
      .map((file, index) => ({ file, name: `${String(index + 1).padStart(2, "0")}-${path.basename(file)}` }));
  } else if (flags.input) {
    const inputDir = path.resolve(flags.input);
    sourceList = fs
      .readdirSync(inputDir)
      .filter((name) => /\.(wav|txt)$/i.test(name))
      .map((name) => ({ file: path.join(inputDir, name), name }));
  } else {
    throw new Error("clips 需要 --latest N 或 --input <資料夾>");
  }
  for (const source of sourceList) fs.copyFileSync(source.file, path.join(clipsDir, source.name));
  const wavCount = sourceList.filter((source) => source.name.toLowerCase().endsWith(".wav")).length;
  console.log(`已複製 ${wavCount} 段錄音到 ${clipsDir}`);
  console.log("下一步：每段錄音旁邊可以放同名的 .txt，寫你原本想打的文字（標準答案，選填）。");
}

export function loadConfig(file) {
  const config = JSON.parse(fs.readFileSync(file ?? path.join(HERE, "models.json"), "utf8"));
  if (!Array.isArray(config.stt) || !Array.isArray(config.cleanup)) {
    throw new Error("設定檔要有 stt 和 cleanup 兩個陣列");
  }
  return config;
}

function readVocabulary(file) {
  if (!file) return undefined;
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

/** 金鑰：環境變數優先，其次是 App 的鑰匙圈項目（只在 macOS） */
export function makeKeyReader({ env = process.env, platform = process.platform, run = execFileSync } = {}) {
  const cache = new Map();
  return (account) => {
    if (cache.has(account)) return cache.get(account);
    let key = env[`SAYIT_KEY_${account.toUpperCase()}`];
    if (!key && platform === "darwin") {
      try {
        key = run("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
      } catch {
        key = undefined;
      }
    }
    cache.set(account, key || undefined);
    return key || undefined;
  };
}

async function runPool(jobs, worker) {
  let next = 0;
  const runners = Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, async () => {
    while (next < jobs.length) {
      const job = jobs[next];
      next += 1;
      await worker(job);
    }
  });
  await Promise.all(runners);
}

async function errorText(response, keys) {
  let body;
  try {
    body = await response.text();
  } catch {
    body = "";
  }
  return redactSecrets(`${response.status} ${body}`.slice(0, 400), keys);
}

/** 一段錄音送一個 STT 模型 */
export async function transcribeOnce({ entry, wav, apiKey, locale, vocabulary, fetchImpl = fetch }) {
  const { applyTranscriptTextTransforms } = await import("../../src/lib/transcriptTextTransforms.ts");
  const language = entry.language !== undefined ? entry.language : defaultSttLanguage(entry.model, locale);
  const { url, init } = buildSttRequest({ modelId: entry.model, wav, apiKey, language, termList: vocabulary });
  const started = performance.now();
  const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(STT_TIMEOUT_MS) });
  if (!response.ok) return { error: await errorText(response, [apiKey]) };
  const text = parseSttResponse(entry.model, await response.json());
  const ms = Math.round(performance.now() - started);
  return { text: applyTranscriptTextTransforms(text, language ?? locale), ms };
}

/** 一段文字送一個潤稿模型；流程與 enhancer.ts 的 enhanceText 相同 */
export async function cleanupOnce({ entry, rawText, apiKey, locale, vocabulary, customPrompt, fetchImpl = fetch }) {
  const { buildEnhanceMessages, stripTranscriptTags } = await import("../../src/lib/enhanceMessages.ts");
  const { buildFetchParams, getDefaultMaxTokens, getProviderIdForModel, parseProviderResponse } = await import(
    "../../src/lib/llmProvider.ts"
  );
  const { getMinimalPromptForLocale } = await import("../../src/i18n/prompts.ts");
  const { applyTranscriptTextTransforms } = await import("../../src/lib/transcriptTextTransforms.ts");

  const providerId = getProviderIdForModel(entry.model);
  const isRevisedBuiltinPrompt = customPrompt === undefined;
  const request = {
    model: entry.model,
    messages: buildEnhanceMessages(rawText, {
      systemPrompt: customPrompt ?? getMinimalPromptForLocale(locale),
      vocabularyTermList: vocabulary,
      promptLocale: locale,
      isRevisedBuiltinPrompt,
    }),
    temperature: 0.1,
    maxTokens: getDefaultMaxTokens(providerId),
  };
  const thinking = entry.thinking ?? "off";
  const send = (level) => {
    const { url, init } = buildFetchParams(providerId, { ...request, thinking: level }, apiKey);
    return fetchImpl(url, { ...init, signal: AbortSignal.timeout(LLM_TIMEOUT_MS) });
  };

  const started = performance.now();
  let response = await send(thinking);
  if (!response.ok && providerId === "openrouter" && thinking === "off") {
    const body = await response.text();
    if (response.status === 400 && /reason|effort|think/i.test(body)) {
      response = await send("minimal");
    } else {
      return { error: redactSecrets(`${response.status} ${body}`.slice(0, 400), [apiKey]) };
    }
  }
  if (!response.ok) return { error: await errorText(response, [apiKey]) };
  const result = parseProviderResponse(providerId, await response.json());
  const ms = Math.round(performance.now() - started);
  let text = result.text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  if (isRevisedBuiltinPrompt) text = stripTranscriptTags(text);
  if (!text) return { error: "模型回傳空白" };
  return { text: applyTranscriptTextTransforms(text, locale), ms };
}

function printPlan(label, jobs, missingKeyList, extra) {
  const perVariant = {};
  for (const job of jobs) perVariant[job.variant] = (perVariant[job.variant] ?? 0) + 1;
  console.log(`${label}：要送 ${jobs.length} 次請求${extra}`);
  for (const [variant, count] of Object.entries(perVariant)) console.log(`  ${variant}：${count} 次`);
  for (const missing of missingKeyList) console.log(`  略過 ${missing}`);
}

async function runStt(outDir, flags) {
  const config = loadConfig(flags.config);
  const clips = listClips(outDir);
  if (clips.length === 0) throw new Error(`${outDir}/clips 裡沒有錄音：先執行 clips 步驟`);
  const locale = flags.locale ?? "zh-TW";
  const vocabulary = readVocabulary(flags.vocab);
  const readKey = makeKeyReader();

  const missingKeyList = [];
  const entryByVariant = new Map();
  for (const entry of config.stt) {
    const account = keyAccountForSttModel(entry.model);
    if (!readKey(account)) {
      missingKeyList.push(`${variantKey(entry)}（沒有 ${account} 金鑰）`);
      continue;
    }
    entryByVariant.set(variantKey(entry), entry);
  }
  const results = readResults(outDir);
  const jobs = pendingJobs(
    clips.map((clip) => clip.id),
    [...entryByVariant.keys()],
    results.stt,
  );
  const seconds = clips.reduce((sum, clip) => sum + wavSeconds(fs.readFileSync(clip.file)), 0);
  printPlan("STT", jobs, missingKeyList, `（${clips.length} 段錄音，共 ${Math.round(seconds)} 秒）`);
  if (jobs.length > 0 && !flags.yes) {
    console.log("加上 --yes 才會真的送出。");
    return;
  }

  const clipById = new Map(clips.map((clip) => [clip.id, clip]));
  let finished = 0;
  await runPool(jobs, async ({ clipId, variant }) => {
    const entry = entryByVariant.get(variant);
    const apiKey = readKey(keyAccountForSttModel(entry.model));
    let outcome;
    try {
      outcome = await transcribeOnce({
        entry,
        wav: fs.readFileSync(clipById.get(clipId).file),
        apiKey,
        locale,
        vocabulary,
      });
    } catch (error) {
      outcome = { error: redactSecrets(String(error?.message ?? error), [apiKey]) };
    }
    results.stt[clipId] ??= {};
    results.stt[clipId][variant] = outcome;
    writeResults(outDir, results);
    finished += 1;
    console.log(`[${finished}/${jobs.length}] ${clipId} · ${variant} ${outcome.error ? `失敗：${outcome.error}` : "完成"}`);
  });

  const variantList = config.stt.map(variantKey).filter((variant) => entryByVariant.has(variant));
  const report = path.join(outDir, "stt-report.html");
  fs.writeFileSync(
    report,
    renderReport({
      title: "STT 盲測",
      storageKey: `sayit-ab:stt:${outDir}`,
      clips,
      variantList,
      results: results.stt,
      hint: "只算 AI 潤稿救不回來的錯：人名或專有名詞聽錯、英文變成錯的音譯、漏掉一段、被翻成別的語言。標點、簡繁、贅字不算。",
    }),
  );
  console.log(`報告：${report}（用 open 指令或在 Finder 雙擊打開）`);
}

async function runCleanup(outDir, flags) {
  if (!flags.from) throw new Error('cleanup 需要 --from "<STT 名稱>"，名稱見 stt-report.html 揭曉後的模型名稱');
  const { getProviderIdForModel } = await import("../../src/lib/llmProvider.ts");
  const config = loadConfig(flags.config);
  const clips = listClips(outDir);
  const results = readResults(outDir);
  const locale = flags.locale ?? "zh-TW";
  const vocabulary = readVocabulary(flags.vocab);
  const customPrompt = flags.prompt ? fs.readFileSync(flags.prompt, "utf8").trim() : undefined;
  const readKey = makeKeyReader();

  const sourceClips = clips
    .map((clip) => ({ ...clip, source: results.stt[clip.id]?.[flags.from]?.text }))
    .filter((clip) => clip.source);
  if (sourceClips.length === 0) throw new Error(`results.json 裡沒有「${flags.from}」的 STT 結果`);

  const missingKeyList = [];
  const entryByVariant = new Map();
  for (const entry of config.cleanup) {
    const account = getProviderIdForModel(entry.model);
    if (!readKey(account)) {
      missingKeyList.push(`${variantKey(entry)}（沒有 ${account} 金鑰）`);
      continue;
    }
    entryByVariant.set(variantKey(entry), entry);
  }
  const promptName = flags.prompt ? path.basename(flags.prompt) : "內建精簡";
  const group = `${flags.from} → ${promptName}${vocabulary ? " + 字典" : ""}`;
  results.cleanup[group] ??= {};
  const done = results.cleanup[group];
  const jobs = pendingJobs(
    sourceClips.map((clip) => clip.id),
    [...entryByVariant.keys()],
    done,
  );
  printPlan("潤稿", jobs, missingKeyList, `（來源：${group}）`);
  if (jobs.length > 0 && !flags.yes) {
    console.log("加上 --yes 才會真的送出。");
    return;
  }

  const clipById = new Map(sourceClips.map((clip) => [clip.id, clip]));
  let finished = 0;
  await runPool(jobs, async ({ clipId, variant }) => {
    const entry = entryByVariant.get(variant);
    const apiKey = readKey(getProviderIdForModel(entry.model));
    let outcome;
    try {
      outcome = await cleanupOnce({
        entry,
        rawText: clipById.get(clipId).source,
        apiKey,
        locale,
        vocabulary,
        customPrompt,
      });
    } catch (error) {
      outcome = { error: redactSecrets(String(error?.message ?? error), [apiKey]) };
    }
    done[clipId] ??= {};
    done[clipId][variant] = outcome;
    writeResults(outDir, results);
    finished += 1;
    console.log(`[${finished}/${jobs.length}] ${clipId} · ${variant} ${outcome.error ? `失敗：${outcome.error}` : "完成"}`);
  });

  const variantList = config.cleanup.map(variantKey).filter((variant) => entryByVariant.has(variant));
  const slug = group.replace(/[^\w.-]+/g, "_").slice(0, 80);
  const report = path.join(outDir, `cleanup-report-${slug}.html`);
  fs.writeFileSync(
    report,
    renderReport({
      title: `潤稿盲測：${group}`,
      storageKey: `sayit-ab:cleanup:${outDir}:${group}`,
      clips: sourceClips,
      variantList,
      results: done,
      hint: "錯誤數：意思被改、自己加內容、英文被翻成中文、改口沒處理對、用詞不是台灣用語，各算一個。",
    }),
  );
  console.log(`報告：${report}（用 open 指令或在 Finder 雙擊打開）`);
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (!["clips", "stt", "cleanup"].includes(command)) {
    console.log(USAGE);
    process.exitCode = command ? 1 : 0;
    return;
  }
  const outDir = resolveOutDir(flags.out);
  fs.mkdirSync(outDir, { recursive: true });
  if (command === "clips") copyClips(outDir, flags);
  if (command === "stt") await runStt(outDir, flags);
  if (command === "cleanup") await runCleanup(outDir, flags);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
