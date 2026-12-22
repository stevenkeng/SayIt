import { createI18n } from "vue-i18n";
import { FALLBACK_LOCALE } from "./languageConfig";
import { FORK_MESSAGES, mergeMessages } from "./forkMessages";
import zhTW from "./locales/zh-TW.json";
import en from "./locales/en.json";
import ja from "./locales/ja.json";
import zhCN from "./locales/zh-CN.json";
import ko from "./locales/ko.json";

const i18n = createI18n({
  legacy: false,
  locale: FALLBACK_LOCALE,
  fallbackLocale: "en",
  // Fork：併進 fork 的字串
  messages: {
    "zh-TW": mergeMessages(zhTW, FORK_MESSAGES["zh-TW"]),
    en: mergeMessages(en, FORK_MESSAGES.en),
    ja: mergeMessages(ja, FORK_MESSAGES.ja),
    "zh-CN": mergeMessages(zhCN, FORK_MESSAGES["zh-CN"]),
    ko: mergeMessages(ko, FORK_MESSAGES.ko),
  },
});

export default i18n;
