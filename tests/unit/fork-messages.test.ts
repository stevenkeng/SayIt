import { describe, expect, it } from "vitest";
import i18n from "../../src/i18n";
import { FORK_MESSAGES, mergeMessages } from "../../src/i18n/forkMessages";

type Tree = { [key: string]: string | Tree };

function leafList(tree: Tree, prefix = ""): [string, string][] {
  return Object.entries(tree).flatMap(([key, value]): [string, string][] =>
    typeof value === "string" ? [[prefix + key, value]] : leafList(value, `${prefix}${key}.`),
  );
}

/** 字串裡的 {name} 參數 */
function paramsOf(text: string): string {
  return [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort().join(",");
}

const locales = Object.keys(FORK_MESSAGES) as (keyof typeof FORK_MESSAGES)[];

describe("fork 的語系檔", () => {
  it("五個語系的 key 和參數一樣", () => {
    const expected = leafList(FORK_MESSAGES["zh-TW"]).map(([key, text]) => `${key} ${paramsOf(text)}`).sort();
    for (const locale of locales) {
      expect(leafList(FORK_MESSAGES[locale]).map(([key, text]) => `${key} ${paramsOf(text)}`).sort(), locale).toEqual(expected);
    }
  });

  it("不和上游的語系檔重複：上游加了同名的 key 就會失敗", () => {
    const upstream = import.meta.glob("../../src/i18n/locales/*.json", { eager: true, import: "default" }) as Record<string, Tree>;
    for (const locale of locales) {
      const upstreamKeys = new Set(leafList(upstream[`../../src/i18n/locales/${locale}.json`]).map(([key]) => key));
      expect(leafList(FORK_MESSAGES[locale]).filter(([key]) => upstreamKeys.has(key)), locale).toEqual([]);
    }
  });

  it("載入後兩邊的字串都在，同一層的上游字串沒有被蓋掉", () => {
    const messages = i18n.global.getLocaleMessage("zh-TW") as unknown as {
      settings: { provider: Record<string, string> };
      forkLecture: Record<string, string>;
    };
    expect(messages.settings.provider.openrouter).toBe("OpenRouter");
    expect(messages.settings.provider.anthropic).toBe("Anthropic");
    expect(messages.forkLecture.addFiles).toBe("新增音檔");
  });

  it("mergeMessages 不改動傳進來的物件", () => {
    const base = { a: { b: "1" } };
    expect(mergeMessages(base, { a: { c: "2" } })).toEqual({ a: { b: "1", c: "2" } });
    expect(base).toEqual({ a: { b: "1" } });
  });
});
