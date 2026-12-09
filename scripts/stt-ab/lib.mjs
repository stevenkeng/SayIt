// Fork：STT 與潤稿模型比較的純函式（不做 I/O），測試在 tests/unit/stt-ab.test.ts。
// 請求格式與 App 相同：Rust 端見 src-tauri/src/plugins/transcription.rs 與 fork_stt.rs。

export const GROQ_STT_URL = "https://api.groq.com/openai/v1/audio/transcriptions";
export const OPENROUTER_STT_URL = "https://openrouter.ai/api/v1/audio/transcriptions";
export const DEEPGRAM_LISTEN_URL = "https://api.deepgram.com/v1/listen";
export const KEYCHAIN_SERVICE = "io.github.stevenkeng.sayit.apikey";

const WHISPER_PROMPT_PREFIX = "Important Vocabulary: ";
const MAX_WHISPER_PROMPT_TERMS = 50;
const MAX_WHISPER_PROMPT_BYTES = 896;
const MAX_DEEPGRAM_KEYTERMS = 50;
const MAX_DEEPGRAM_KEYTERM_CHARS = 300;

/** 語音模型 id 的前綴決定服務，與 fork_stt::stt_target 相同 */
export function sttTarget(modelId) {
  if (modelId.startsWith("openrouter:") && modelId.length > "openrouter:".length) {
    return { service: "openrouter", apiModel: modelId.slice("openrouter:".length) };
  }
  if (modelId.startsWith("deepgram:") && modelId.length > "deepgram:".length) {
    return { service: "deepgram", apiModel: modelId.slice("deepgram:".length) };
  }
  return { service: "groq", apiModel: modelId };
}

/** 金鑰在鑰匙圈的帳號名稱，與 api_key.rs 的 Provider::account 相同 */
export function keyAccountForSttModel(modelId) {
  return sttTarget(modelId).service;
}

/** 與 transcription.rs 的 format_whisper_prompt 相同：依優先度收詞，再反轉讓最重要的詞在尾端 */
export function formatWhisperPrompt(termList) {
  const encoder = new TextEncoder();
  let totalBytes = encoder.encode(WHISPER_PROMPT_PREFIX).length;
  const terms = [];
  for (const term of termList) {
    const separatorBytes = terms.length === 0 ? 0 : 2;
    const nextBytes = totalBytes + separatorBytes + encoder.encode(term).length;
    if (nextBytes > MAX_WHISPER_PROMPT_BYTES) continue;
    totalBytes = nextBytes;
    terms.push(term);
    if (terms.length === MAX_WHISPER_PROMPT_TERMS) break;
  }
  terms.reverse();
  return `${WHISPER_PROMPT_PREFIX}${terms.join(", ")}`;
}

/** 與 fork_stt::deepgram_query 相同 */
export function deepgramQuery(model, language, termList) {
  const query = [
    ["model", model],
    ["smart_format", "true"],
    ["punctuate", "true"],
  ];
  if (language) query.push(["language", language]);
  else query.push(["detect_language", "true"]);
  if (model.startsWith("nova-3") || model.startsWith("flux")) {
    let totalChars = 0;
    let termCount = 0;
    for (const rawTerm of termList ?? []) {
      const term = rawTerm.trim();
      const chars = [...term].length;
      if (term === "" || totalChars + chars > MAX_DEEPGRAM_KEYTERM_CHARS) continue;
      totalChars += chars;
      termCount += 1;
      query.push(["keyterm", term]);
      if (termCount === MAX_DEEPGRAM_KEYTERMS) break;
    }
  }
  return query;
}

/**
 * 一次轉錄請求的 URL 與 fetch 參數。`wav` 是 Uint8Array。
 * `language` 為 null 時：Groq 與 OpenRouter 不送（自動偵測），Deepgram 送 detect_language。
 */
export function buildSttRequest({ modelId, wav, apiKey, language, termList }) {
  const { service, apiModel } = sttTarget(modelId);
  if (service === "deepgram") {
    const params = new URLSearchParams(deepgramQuery(apiModel, language, termList));
    return {
      url: `${DEEPGRAM_LISTEN_URL}?${params}`,
      init: {
        method: "POST",
        headers: { Authorization: `Token ${apiKey}`, "Content-Type": "audio/wav" },
        body: wav,
      },
    };
  }
  const form = new FormData();
  form.append("file", new Blob([wav], { type: "audio/wav" }), "recording.wav");
  form.append("model", apiModel);
  form.append("response_format", service === "openrouter" ? "json" : "verbose_json");
  if (language) form.append("language", language);
  if (termList && termList.length > 0) form.append("prompt", formatWhisperPrompt(termList));
  return {
    url: service === "openrouter" ? OPENROUTER_STT_URL : GROQ_STT_URL,
    init: { method: "POST", headers: { Authorization: `Bearer ${apiKey}` }, body: form },
  };
}

function isCjkChar(char) {
  const code = char.codePointAt(0);
  return (
    (code >= 0x3000 && code <= 0x303f) ||
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef) ||
    (code >= 0x20000 && code <= 0x2fa1f)
  );
}

/** 與 fork_stt::remove_spaces_between_cjk 相同：只移除兩側都是中日文字的半形空格 */
export function removeSpacesBetweenCjk(text) {
  const chars = [...text];
  let result = "";
  let index = 0;
  while (index < chars.length) {
    if (chars[index] !== " ") {
      result += chars[index];
      index += 1;
      continue;
    }
    let runEnd = index;
    while (runEnd < chars.length && chars[runEnd] === " ") runEnd += 1;
    const before = [...result].at(-1);
    const after = chars[runEnd];
    const betweenCjk = before !== undefined && after !== undefined && isCjkChar(before) && isCjkChar(after);
    if (!betweenCjk) result += chars.slice(index, runEnd).join("");
    index = runEnd;
  }
  return result;
}

export function parseSttResponse(modelId, json) {
  if (sttTarget(modelId).service === "deepgram") {
    const transcript = json?.results?.channels?.[0]?.alternatives?.[0]?.transcript ?? "";
    return removeSpacesBetweenCjk(transcript.trim());
  }
  return (json?.text ?? "").trim();
}

/** 把金鑰從錯誤訊息裡拿掉（服務有時會把收到的金鑰寫回錯誤內容） */
export function redactSecrets(text, keys) {
  let result = text;
  for (const key of keys) {
    if (key) result = result.split(key).join("***");
  }
  return result;
}

/** 一個比較項目的名稱：模型，加上非預設的語言或思考強度 */
export function variantKey(entry) {
  const parts = [entry.model];
  if (entry.language !== undefined) parts.push(`lang=${entry.language ?? "auto"}`);
  if (entry.thinking && entry.thinking !== "off") parts.push(`thinking=${entry.thinking}`);
  return parts.join(" ");
}

/** App 選「自動偵測」時送的語言：Deepgram 送介面語言，其他不送 */
export function defaultSttLanguage(modelId, interfaceLocale) {
  return sttTarget(modelId).service === "deepgram" ? interfaceLocale : null;
}

/**
 * 還沒有成功結果的工作。已經成功的不重跑，避免重複付費；失敗的重跑。
 * `done` 是 { [clipId]: { [variant]: { text?, error? } } }。
 */
export function pendingJobs(clipIdList, variantList, done) {
  const jobs = [];
  for (const clipId of clipIdList) {
    for (const variant of variantList) {
      const previous = done?.[clipId]?.[variant];
      if (!previous || previous.error) jobs.push({ clipId, variant });
    }
  }
  return jobs;
}

/** 固定種子的亂數（mulberry32），讓同一份報告每次打開的順序一樣 */
function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function hashText(text) {
  let hash = 2166136261;
  for (const char of text) {
    hash ^= char.codePointAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/** 每段錄音各自打亂比較項目的順序，評分時看不出是哪個模型 */
export function blindOrder(clipId, variantList) {
  const random = seededRandom(hashText(clipId));
  const order = [...variantList];
  for (let index = order.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [order[index], order[swap]] = [order[swap], order[index]];
  }
  return order;
}

export function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

/**
 * 盲測報告（單一 HTML 檔，用瀏覽器直接打開）。分數存在瀏覽器的 localStorage。
 * `clips`：[{ id, audio（相對路徑）, reference?, source? }]
 * `results`：{ [clipId]: { [variant]: { text?, error?, ms? } } }
 */
export function renderReport({ title, storageKey, clips, variantList, results, hint }) {
  const clipHtml = clips
    .map((clip, clipIndex) => {
      const order = blindOrder(clip.id, variantList);
      const cards = order
        .map((variant, index) => {
          const result = results[clip.id]?.[variant] ?? {};
          const body = result.error
            ? `<p class="error">失敗：${escapeHtml(result.error)}</p>`
            : `<p class="text">${escapeHtml(result.text ?? "（沒有結果）")}</p>`;
          const time = result.ms === undefined ? "" : `${(result.ms / 1000).toFixed(1)} 秒`;
          return `<div class="card" data-variant="${escapeHtml(variant)}">
  <div class="head"><b>${LETTERS[index]}</b><span class="name" hidden>${escapeHtml(variant)} · ${time}</span></div>
  ${body}
  <label>錯誤數 <input type="number" min="0" class="errors"></label>
  <label><input type="checkbox" class="best"> 最好</label>
</div>`;
        })
        .join("\n");
      const reference = clip.reference
        ? `<p class="reference">我想打的：${escapeHtml(clip.reference)}</p>`
        : "";
      const source = clip.source ? `<p class="source">STT 原文：${escapeHtml(clip.source)}</p>` : "";
      return `<section data-clip="${escapeHtml(clip.id)}">
<h2>${clipIndex + 1}. ${escapeHtml(clip.id)}</h2>
<audio controls preload="none" src="${escapeHtml(clip.audio)}"></audio>
${reference}${source}
<div class="cards">${cards}</div>
</section>`;
    })
    .join("\n");

  return `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
body { font: 16px/1.6 -apple-system, "PingFang TC", sans-serif; max-width: 1100px; margin: 0 auto; padding: 16px; color: #222; }
section { border-top: 1px solid #ccc; padding: 8px 0 16px; }
.cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 8px; }
.card { border: 1px solid #ddd; border-radius: 6px; padding: 8px; }
.card label { margin-right: 12px; font-size: 14px; }
.card input.errors { width: 4em; }
.text { white-space: pre-wrap; }
.error { color: #b00; }
.reference { background: #eef6ee; padding: 4px 8px; }
.source { background: #f3f3f3; padding: 4px 8px; }
.name { margin-left: 8px; color: #555; font-size: 14px; }
table { border-collapse: collapse; margin: 16px 0; }
td, th { border: 1px solid #ccc; padding: 4px 8px; text-align: left; }
.hint { color: #555; }
</style>
</head>
<body>
<h1>${escapeHtml(title)}</h1>
<p class="hint">${escapeHtml(hint)}</p>
<p><button id="reveal">評完了：顯示模型名稱和總分</button></p>
<div id="summary"></div>
${clipHtml}
<script>
const storageKey = ${JSON.stringify(storageKey)};
const saved = JSON.parse(localStorage.getItem(storageKey) || "{}");
function cardKey(card) { return card.closest("section").dataset.clip + "|" + card.dataset.variant; }
for (const card of document.querySelectorAll(".card")) {
  const entry = saved[cardKey(card)] || {};
  const errors = card.querySelector(".errors");
  const best = card.querySelector(".best");
  if (entry.errors !== undefined) errors.value = entry.errors;
  best.checked = Boolean(entry.best);
  const save = () => {
    saved[cardKey(card)] = { errors: errors.value === "" ? undefined : Number(errors.value), best: best.checked };
    localStorage.setItem(storageKey, JSON.stringify(saved));
  };
  errors.addEventListener("input", save);
  best.addEventListener("change", save);
}
document.getElementById("reveal").addEventListener("click", () => {
  const totals = {};
  for (const card of document.querySelectorAll(".card")) {
    card.querySelector(".name").hidden = false;
    const variant = card.dataset.variant;
    const total = totals[variant] || (totals[variant] = { errors: 0, scored: 0, best: 0, failed: 0 });
    const entry = saved[cardKey(card)] || {};
    if (entry.errors !== undefined) { total.errors += entry.errors; total.scored += 1; }
    if (entry.best) total.best += 1;
    if (card.querySelector(".error")) total.failed += 1;
  }
  const rows = Object.entries(totals)
    .sort((a, b) => a[1].errors - b[1].errors)
    .map(([variant, total]) => "<tr><td>" + variant.replace(/[<&]/g, "") + "</td><td>" + total.errors + "</td><td>" + total.scored + "</td><td>" + total.best + "</td><td>" + total.failed + "</td></tr>")
    .join("");
  document.getElementById("summary").innerHTML = "<table><tr><th>模型</th><th>錯誤總數</th><th>已評段數</th><th>最好次數</th><th>失敗</th></tr>" + rows + "</table>";
});
</script>
</body>
</html>
`;
}
