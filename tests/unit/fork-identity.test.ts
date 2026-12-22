import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Fork：這些值一變，已安裝的 App 就收不到更新，或使用者要重新輸入 API key、重新授權。
// 從上游 merge 後這個測試失敗時，改回 fork 的值，不要改測試。
const FORK_IDENTIFIER = "io.github.stevenkeng.sayit";
const FORK_UPDATE_URL = "https://github.com/stevenkeng/SayIt/releases/latest/download/latest.json";
const FORK_UPDATER_KEY_ID = "E3551475B8692A67";

interface UpdaterConfig {
  endpoints: string[];
  pubkey: string;
}

function readJson(path: string) {
  return JSON.parse(readFileSync(path, "utf8"));
}

describe("fork 身分與自動更新", () => {
  const releaseConfig = readJson("src-tauri/tauri.fork-release.conf.json");
  const baseConfig = readJson("src-tauri/tauri.conf.json");

  it("正式版設定用 fork 的 bundle id、名稱與版本格式", () => {
    expect(releaseConfig.identifier).toBe(FORK_IDENTIFIER);
    expect(releaseConfig.productName).toBe("SayIt Fork");
    expect(releaseConfig.version).toMatch(/^\d+\.\d+\.\d+-fork\.\d+$/);
  });

  it("正式版只向 fork 的 release 檢查更新，並用 fork 的公鑰驗證", () => {
    const updater: UpdaterConfig = releaseConfig.plugins.updater;
    expect(updater.endpoints).toEqual([FORK_UPDATE_URL]);
    const publicKey = Buffer.from(updater.pubkey, "base64").toString("utf8");
    expect(publicKey).toContain(`minisign public key: ${FORK_UPDATER_KEY_ID}`);
  });

  it("開發用的 tauri.conf.json 與正式版設定一致", () => {
    expect(baseConfig.identifier).toBe(FORK_IDENTIFIER);
    expect(baseConfig.plugins.updater.endpoints).toEqual(releaseConfig.plugins.updater.endpoints);
    expect(baseConfig.plugins.updater.pubkey).toBe(releaseConfig.plugins.updater.pubkey);
  });

  it("API key 存在 fork 自己的鑰匙圈服務名稱下", () => {
    const keychain = readFileSync("src-tauri/src/api_key/native.rs", "utf8");
    expect(keychain).toContain(`const API_KEY_SERVICE: &str = "${FORK_IDENTIFIER}.apikey";`);
    expect(keychain).toContain(`const SYNC_SERVICE: &str = "${FORK_IDENTIFIER}.sync";`);
  });

  it("發版腳本先跑過所有檢查，才改版本、打包和發佈", () => {
    const script = readFileSync("scripts/release-fork.sh", "utf8");
    const versionChange = script.indexOf('data["version"] = version');
    expect(versionChange).toBeGreaterThan(0);
    for (const check of [
      "pnpm exec vue-tsc --noEmit",
      "pnpm test",
      "cargo clippy --workspace --all-targets -- -D warnings",
      "cargo test --workspace",
    ]) {
      const position = script.search(new RegExp(`^ *(\\(cd src-tauri && )?${check}`, "m"));
      expect(position, check).toBeGreaterThan(0);
      expect(position, check).toBeLessThan(versionChange);
    }
    expect(script).toContain("set -euo pipefail");
  });

  it("發版腳本檢查簽章身分、更新設定與更新簽章", () => {
    const script = readFileSync("scripts/release-fork.sh", "utf8");
    expect(script).toContain('--config "$PWD/$RELEASE_CONFIG"');
    expect(script).toContain("certificate leaf = H");
    expect(script).toContain('grep -qaF "$UPDATE_URL" "$BINARY"');
    expect(script).toContain('grep -qaF "$UPDATE_PUBKEY" "$BINARY"');
    expect(script).toContain("minisign -Vq");
    expect(script).toContain("is not greater than the latest release");
  });
});
