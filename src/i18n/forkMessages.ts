// Fork：fork 加的字串放在 fork/<locale>.json，載入時併進上游的語系檔，
// 上游的 locales/*.json 保持原樣，merge 時不會衝突。
import enFork from "./fork/en.json";
import jaFork from "./fork/ja.json";
import koFork from "./fork/ko.json";
import zhCNFork from "./fork/zh-CN.json";
import zhTWFork from "./fork/zh-TW.json";

interface MessageTree {
  [key: string]: string | MessageTree;
}

/** 兩邊都是物件就往下併；同一個 key 兩邊都有字串時用 fork 的 */
export function mergeMessages<Base extends MessageTree, Fork extends MessageTree>(base: Base, fork: Fork): Base & Fork {
  const merged: MessageTree = { ...base };
  for (const [key, value] of Object.entries(fork)) {
    const current = merged[key];
    merged[key] = typeof current === "object" && typeof value === "object" ? mergeMessages(current, value) : value;
  }
  return merged as Base & Fork;
}

export const FORK_MESSAGES = {
  "zh-TW": zhTWFork,
  en: enFork,
  ja: jaFork,
  "zh-CN": zhCNFork,
  ko: koFork,
};
