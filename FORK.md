# SayIt Fork

A personal fork of [chenjackle45/SayIt](https://github.com/chenjackle45/SayIt) (MIT). It is for
personal use and is not sent back to the upstream repository.

## What is different

| Area | Upstream | Fork |
|------|----------|------|
| Speech-to-text | Groq only | Groq, OpenRouter (Whisper, GPT-4o Transcribe, Nova-3, Grok STT, or any model id) or Deepgram (Nova-3, or any model id) |
| Text cleanup | Groq, OpenAI, Anthropic, Gemini | The same, plus OpenRouter (presets or any model slug), plus every Claude model that Anthropic offers to the API key: the list comes from Anthropic, so a new model needs no app update |
| Notch HUD | Fixed 40 px gap in the middle | The gap follows the real notch width, so the right side is not hidden |
| App identity | `tw.jackle.sayit`, Developer ID | `io.github.stevenkeng.sayit`, self-signed certificate |
| API keys | iCloud keychain group of the author's team | Local login keychain of the Mac (no iCloud sync, no iOS app) |
| Crash reports | Sentry | None: release builds refuse a Sentry DSN |
| Updates | Releases of the upstream repository | Releases of this repository |
| Issue links | Upstream issues | Issues of this repository |
| Audio files | None | Transcribe long recordings (lectures) in parts, with an optional cleanup and the cost before and after. Each part is saved in the app's data folder (`lecture-results/`, one JSON per file) as soon as its text arrives. After a stop, a crash or an update, "Transcribe" goes on from there: the app reads the original recording again and sends only the missing parts. "View" on a saved file can send its failed parts again. Quitting or updating during a transcription asks first, then waits for the parts already sent. "Remove" and "Clear all" ask before they delete a saved result |
| Escape during a transcription | The recording stays on disk, but History does not show it | History keeps a failed record with the recording (and the text, when it was ready), so it can be transcribed again |
| Sync to phone | The phone apps of the upstream project | The same page. The phone apps are upstream's: they get only the Groq, OpenAI, Anthropic and Gemini keys, and they do not know the fork's models (OpenRouter, Deepgram, and the Claude models other than Haiku) |
| History | One record at a time | Select many records (⌘-click, ⇧-click, ⇧↑↓, ⌘A), then "Compare models…": runs several speech or cleanup models on the same records, shows the results side by side without names, and changes a record only when you press "Use this" |

The fork installs next to the upstream app; both can stay installed. On its first launch the
fork copies the upstream app's data (history, dictionary, settings) once, after the upstream app
has quit. API keys are not copied: enter them again in Settings.

## Install

1. Download the `.dmg` from the latest release and drag the app to Applications.
2. The app is not notarized. The first time, open it, then go to System Settings → Privacy &
   Security and press "Open Anyway".
3. Grant the microphone, accessibility and input monitoring permissions when SayIt asks.

Updates signed with the same certificate keep these permissions.

The keychain is different. After each update, macOS asks for the login password once for each
saved API key. The app has no Apple Team ID, so the keychain knows the app only by the hash of
each build, and each build has a new hash. Choose "Always Allow": "Allow" asks again at the next
launch.

## Compare speech-to-text and cleanup models

History → select records (⌘-click, ⇧-click, ⇧↑↓, ⌘A) → "Compare models…". Choose "Speech
models" to transcribe the saved recordings again, or "Cleanup models" to clean up the saved
transcripts again with the current prompt and vocabulary. With two or more models the names stay
hidden: mark the bad results, then press "Show model names". The summary puts the model with the
fewest bad marks and failures first. Nothing changes in a record until "Use this" or "Apply to
all". The results stay in memory only.

The older command-line script (`scripts/stt-ab`) was removed on 2026-12-10. It is in the history at
commit 854c7ba, if a test needs reference texts or a custom prompt file.

## Claude model list

The app reads `GET /v1/models` with the saved Anthropic key (free, no tokens): at launch and when
Settings opens, at most once in 24 hours, or with "Update list". The result is in `settings.json`
(`anthropicModelCatalog`). Without it, the app uses the built-in list in `forkModels.ts`.

- Code: `src/lib/anthropicCatalog.ts` (list, prices), `src/lib/anthropicModelsApi.ts` (request).
- The list also says which thinking settings a model accepts, and `thinking.ts` follows it. When a
  model still rejects a parameter (400), the app sends the request once more with only the
  required fields, and keeps to that for this model until the app restarts.
- Anthropic's API gives no prices. A model that is not in `PRICE_PER_MILLION` or in the built-in
  list works, but shows "Price unknown" and counts as $0 in the usage figures.
- A model that Anthropic retires stays selected, and Settings asks for another choice.

## Sync with upstream

```sh
git fetch upstream
git merge vX.Y.Z                # the upstream release tag; resolve conflicts; fork code is marked "Fork："
export PATH="/opt/homebrew/opt/rustup/bin:$PATH"   # the sync test runs rustc
pnpm test && (cd src-tauri && cargo clippy --workspace --all-targets -- -D warnings && cargo test)
git push origin main
```

Run the Rust checks on the mini. The desktop (WSL) has no WebKit or GTK, so it cannot build the
app.

Merge, do not rebase. The release tags (`v0.22.0-fork.1` and later) are on the history of `main`,
and a rebase needs a force-push that takes them off it.

Merge an upstream release tag (`git merge v0.24.0`), not every commit. Skip a release that has
only phone work.

The fork's strings and models are in files of their own, so the upstream files do not conflict:

- `src/i18n/fork/<locale>.json`: the fork's strings. `src/i18n/index.ts` merges them over
  `src/i18n/locales/`. Do not add a fork string to `locales/`.
- `src/lib/forkModels.ts`: the fork's models and prices. `modelRegistry.ts` appends them.

Look for upstream code that names the app "SayIt" or the bundle id. For example, upstream's move
to the native login item (v0.23.0) looked for `~/Library/LaunchAgents/SayIt.plist`; the fork's
file is `SayIt Fork.plist`, so the fork builds the name from the app name.

The `upstream` remote has no push URL (`DISABLED_no_push_to_upstream`), so a push cannot reach
the upstream repository.

What a merge must not change. `tests/unit/fork-identity.test.ts` fails when one of them changes:
keep the fork value, not the upstream value.

- The bundle id `io.github.stevenkeng.sayit` and the name "SayIt Fork".
- The updater URL (this repository's `latest.json`) and the updater public key.
- The keychain service names in `src-tauri/src/api_key/native.rs`.

`src-tauri/tauri.fork-release.conf.json` also holds the bundle id, the name and the updater
settings, and the release build applies it last. So a merge that changes `tauri.conf.json` still
gives a release with the fork values.

## Release

On the Mac mini: `scripts/release-fork.sh X.Y.Z-fork.N "notes"`. Use the upstream version for
X.Y.Z and count N up from 1 for each fork release of that version. The script first runs the type
check, `pnpm test`, clippy and `cargo test`, and stops when one fails. Then it builds, signs and
checks the bundle, commits the version, tags, and publishes the release with `latest.json`
for the updater.

Before it publishes, the script stops when one of these is wrong:

- The version is not greater than the latest release. The updater installs only a greater
  version.
- The designated requirement is not "the bundle id and this certificate". macOS keeps the API
  keys and the permissions for the app that matches it.
- The binary does not contain the fork updater URL and public key, or contains the upstream URL.
- The updater signature of the archive does not verify with the public key in the app.

The fork version is only in `src-tauri/tauri.fork-release.conf.json`. `tauri.conf.json` and
`package.json` keep the upstream version, so a merge from upstream does not conflict on it.

The secrets stay outside the repository, in `~/.config/sayit-fork/` on the mini (a copy is on
the desktop): the updater key (`updater2.key` and its password file) and the signing
certificate. If the updater key is lost, installed
apps cannot update any more. If the signing certificate is lost, the next update needs the
permissions granted again.
