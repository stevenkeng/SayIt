# SayIt Fork

A personal fork of chenjackle45/SayIt: a speech-to-text desktop app (Tauri 2, Vue 3, Rust). `FORK.md` says what is different.
`CLAUDE.md` is upstream's file. Its architecture, code rules, naming and commands apply here, and so do `.claude/rules/*.md`: read the one for the files that you change. Where they disagree with this file, this file wins.

## What does not apply from upstream

- The author's process: the Codex plan and implementation gates, the wait for commit approval, "do not push", the community commitments and the issue replies (`CLAUDE.md`, "閘門與 git"; `docs/development-process.md`).
- `scripts/release.sh` and upstream's release workflow. The fork releases with `scripts/release-fork.sh`.

## Commands

- Checks, before a commit: `pnpm test` and `npx vue-tsc --noEmit`.
- On the desktop, two tests fail because their tools are not installed there: `cleanup-models.test.ts` (`sqlite3`) and `sync-alignment.test.ts` (`rustc`). They pass on the mini.
- Rust checks, on the Mac mini only: the clippy and `cargo test` line in `CLAUDE.md`. The desktop (WSL) has no WebKit or GTK, so it cannot build the app.

## Deploy

- A push to `main` publishes nothing and runs no checks: GitHub Actions is off in this repo (2026-12-22). Push to `origin` only, never to `upstream`.
- Release, on the mini: `scripts/release-fork.sh X.Y.Z-fork.N "notes"` (`FORK.md`, "Release"). Installed apps update from it.

## Traps

- The repo is public: no keys, no user data, no private paths of other projects.
- `gh` uses the upstream repo by default here. Add `-R stevenkeng/SayIt`, or a command reads or writes the author's issues, pull requests and runs.
- Goal (owner, 2026-12-23): keep the fork's own features and follow upstream's new releases regularly. Nothing goes back to upstream.
- Sync with a merge of the upstream release tag, never with a rebase (`FORK.md`, "Sync with upstream"): a rebase needs a force-push that takes the release tags off `main`.
- Mark a fork edit in an upstream file with "Fork：". Fork-only UI goes in `src/components/fork/`, fork strings in `src/i18n/fork/`, fork models in `src/lib/forkModels.ts`.
- `tests/unit/fork-identity.test.ts` guards the bundle ID, the name, the updater URL and key, and the keychain names. Keep the fork's values.
