# SayIt Fork

A personal fork of [chenjackle45/SayIt](https://github.com/chenjackle45/SayIt) (MIT). It is for
personal use and is not sent back to the upstream repository.

## What is different

| Area | Upstream | Fork |
|------|----------|------|
| Speech-to-text | Groq only | Groq, OpenRouter (Whisper, GPT-4o Transcribe, Nova-3, Grok STT, or any model id) or Deepgram (Nova-3, or any model id) |
| Text cleanup | Groq, OpenAI, Anthropic, Gemini | The same, plus OpenRouter (presets or any model slug), plus Claude Sonnet 5.5 and Opus 5.5 on Anthropic |
| Notch HUD | Fixed 40 px gap in the middle | The gap follows the real notch width, so the right side is not hidden |
| App identity | `tw.jackle.sayit`, Developer ID | `io.github.stevenkeng.sayit`, self-signed certificate |
| API keys | iCloud keychain group of the author's team | Local login keychain of the Mac (no iCloud sync, no iOS app) |
| Crash reports | Sentry | None: release builds refuse a Sentry DSN |
| Updates | Releases of the upstream repository | Releases of this repository |
| Issue links | Upstream issues | Issues of this repository |
| History | One record at a time | Select many records (⌘-click, ⇧-click, ⇧↑↓, ⌘A), then "Compare models…": runs several speech models on the same recordings, shows the results side by side (blind by default), and changes a record only when you press "Use this" |

The fork installs next to the upstream app; both can stay installed. On its first launch the
fork copies the upstream app's data (history, dictionary, settings) once, after the upstream app
has quit. API keys are not copied: enter them again in Settings.

## Install

1. Download the `.dmg` from the latest release and drag the app to Applications.
2. The app is not notarized. The first time, open it, then go to System Settings → Privacy &
   Security and press "Open Anyway".
3. Grant the microphone, accessibility and input monitoring permissions when SayIt asks.

Updates signed with the same certificate keep these permissions.

## Compare speech-to-text and cleanup models

The simple way is in the app: History → select records → "Compare models…". The script below also
compares cleanup models.

`scripts/stt-ab/run.mjs` sends the same recordings to several models and writes a blind report:
a HTML file that hides the model names until you press the reveal button. The cleanup requests
come from the app's own code (`enhanceMessages.ts`, `llmProvider.ts`). The STT requests copy the
Rust code in `fork_stt.rs` and `transcription.rs`. The models to compare are in
`scripts/stt-ab/models.json`. Run it on the Mac, in Terminal:

```sh
cd ~/Documents/SayIt
node scripts/stt-ab/run.mjs clips --latest 25        # copy the 25 newest recordings to ~/sayit-ab/clips
# optional: put <clip>.txt next to each .wav, with the text you meant to type
node scripts/stt-ab/run.mjs stt                       # shows how many paid calls it will send
node scripts/stt-ab/run.mjs stt --yes                 # sends them; writes ~/sayit-ab/stt-report.html
node scripts/stt-ab/run.mjs cleanup --from "<STT model from the report>" --yes
```

- Keys come from `SAYIT_KEY_<SERVICE>` environment variables, or from the app's keychain items.
  macOS asks once for each service. Type the login password and press "Allow".
- A call that succeeded is not sent again. A failed call is sent again on the next run.
- `--vocab <file>` (one term per line) and `--prompt <file>` test the dictionary and a custom
  cleanup prompt. A model entry can add `"language": "zh"` or `"thinking": "low"`.
- The results contain your voice and text. They stay in `~/sayit-ab`, outside the repository.
  The script refuses an output folder inside the repository.

## Sync with upstream

```sh
git fetch upstream
git merge upstream/main         # resolve conflicts; fork code is marked "Fork："
pnpm test && (cd src-tauri && cargo clippy --workspace --all-targets -- -D warnings && cargo test)
git push origin main
```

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
X.Y.Z and count N up from 1 for each fork release of that version. The script builds, signs and
checks the bundle, then commits the version, tags, and publishes the release with `latest.json`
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
