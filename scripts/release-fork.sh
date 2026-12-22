#!/bin/bash
# Fork release: run every test, build, sign with the fork's self-signed certificate, check the bundle,
# then commit the version, tag, and publish a GitHub release on stevenkeng/SayIt that the
# in-app updater reads (latest.json).
#
# Run on the Mac mini (Apple Silicon), on main, with a clean tree:
#   scripts/release-fork.sh 0.22.0-fork.1 "What changed"
#
# The fork version lives only in src-tauri/tauri.fork-release.conf.json (passed with --config),
# so tauri.conf.json and package.json keep upstream's version and never conflict on a merge.
#
# Needs, outside the repo:
#   ~/.config/sayit-fork/updater2.key                updater private key (minisign)
#   ~/.config/sayit-fork/updater2.key.password       its password
#   ~/.config/sayit-fork/signing/keychain-password   password of the signing keychain
#   ~/.config/sayit-fork/signing/cert.pem            public certificate (attached to the release)
#   ~/Library/Keychains/sayit-fork-signing.keychain-db  holds "SayIt Fork Self-Signed"
set -euo pipefail

REPO="stevenkeng/SayIt"
CONFIG_DIR="$HOME/.config/sayit-fork"
KEYCHAIN="$HOME/Library/Keychains/sayit-fork-signing.keychain-db"
IDENTITY="SayIt Fork Self-Signed"
BUNDLE_ID="io.github.stevenkeng.sayit"
APP_NAME="SayIt Fork"
RELEASE_CONFIG="src-tauri/tauri.fork-release.conf.json"
BUNDLE_DIR="src-tauri/target/release/bundle"

die() {
  echo "error: $*" >&2
  exit 1
}

VERSION="${1:-}"
NOTES="${2:-SayIt Fork v$VERSION}"
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+-fork\.[0-9]+$ ]] || die "usage: $0 X.Y.Z-fork.N [notes]"
[[ "$(uname -s)" == "Darwin" && "$(uname -m)" == "arm64" ]] || die "run this on the Apple Silicon Mac mini"

cd "$(git rev-parse --show-toplevel)"

# Homebrew's rustup keeps cargo outside the default PATH.
if ! command -v cargo >/dev/null && [[ -x /opt/homebrew/opt/rustup/bin/cargo ]]; then
  export PATH="/opt/homebrew/opt/rustup/bin:$PATH"
fi
command -v cargo >/dev/null || die "cargo is not on PATH"

# ── Checks before anything changes ─────────────────────────
[[ "$(git branch --show-current)" == "main" ]] || die "not on main"
[[ -z "$(git status --porcelain)" ]] || die "the tree is not clean"
[[ "$(git remote get-url --push origin)" == *"stevenkeng/SayIt"* ]] || die "origin does not push to $REPO"
if [[ "$(git remote)" == *upstream* ]]; then
  [[ "$(git remote get-url --push upstream)" == "DISABLED_no_push_to_upstream" ]] || die "upstream must not have a push URL"
fi
git fetch -q origin
git merge-base --is-ancestor origin/main HEAD || die "local main is behind origin/main: pull first"
git rev-parse -q --verify "refs/tags/v$VERSION" >/dev/null && die "tag v$VERSION exists"
git ls-remote --exit-code --tags origin "refs/tags/v$VERSION" >/dev/null 2>&1 && die "tag v$VERSION exists on origin"
gh auth status >/dev/null 2>&1 || die "gh is not signed in"

# The updater installs a release only when its version is greater than the installed one.
LATEST_TAG="$(gh release view --repo "$REPO" --json tagName --jq .tagName 2>/dev/null || true)"
if [[ -n "$LATEST_TAG" ]]; then
  python3 - "$LATEST_TAG" "v$VERSION" <<'PY' || die "v$VERSION is not greater than the latest release $LATEST_TAG"
import re, sys
def key(tag):
    m = re.fullmatch(r"v(\d+)\.(\d+)\.(\d+)-fork\.(\d+)", tag)
    if not m:
        sys.exit(f"cannot read the version in {tag}")
    return tuple(int(part) for part in m.groups())
sys.exit(0 if key(sys.argv[2]) > key(sys.argv[1]) else 1)
PY
fi

# Privacy: no crash reporting in fork builds. Sentry turns on only when a DSN is set at build time.
for name in $(compgen -e); do
  if [[ "$name" == *SENTRY* || "$name" == *sentry* ]]; then
    die "$name is set in the environment: unset it"
  fi
done
for env_file in .env*; do
  if [[ -f "$env_file" ]] && grep -qi "SENTRY" "$env_file"; then
    die "$env_file mentions SENTRY: remove it"
  fi
done

for file in "$CONFIG_DIR/updater2.key" "$CONFIG_DIR/updater2.key.password" "$CONFIG_DIR/signing/keychain-password" "$CONFIG_DIR/signing/cert.pem" "$KEYCHAIN"; do
  [[ -f "$file" ]] || die "missing $file"
done

# ── Tests: nothing is built or published when one of them fails ──
# GitHub Actions is off in this repository, so this is the only place that always runs them.
pnpm install --frozen-lockfile
pnpm exec vue-tsc --noEmit
pnpm test
mkdir -p dist   # the Rust build needs the folder to exist
(cd src-tauri && cargo clippy --workspace --all-targets -- -D warnings)
(cd src-tauri && cargo test --workspace)
[[ -z "$(git status --porcelain)" ]] || die "the tests changed files in the tree"
echo "✓ tests"
# ── End of the tests ───────────────────────────────────────

# ── On any failure before the commit: put the version file back, clean up ──
COMMITTED=0
OUT="$(mktemp -d)"
cleanup() {
  if [[ "$COMMITTED" == "0" ]]; then
    git checkout -q -- "$RELEASE_CONFIG" 2>/dev/null || true
  fi
  rm -rf "$OUT"
  security lock-keychain "$KEYCHAIN" 2>/dev/null || true
}
trap cleanup EXIT

# ── Version (only in the fork release config) ──────────────
python3 - "$VERSION" "$RELEASE_CONFIG" <<'PY'
import json, sys
version, path = sys.argv[1], sys.argv[2]
with open(path, encoding="utf-8") as f:
    data = json.load(f)
data["version"] = version
mac = data.setdefault("bundle", {}).setdefault("macOS", {})
mac["bundleVersion"] = str(int(mac.get("bundleVersion", "0")) + 1)
with open(path, "w", encoding="utf-8") as f:
    f.write(json.dumps(data, indent=2) + "\n")
PY

# ── Signing keychain: in the search list, no auto-lock, unlocked ──
security list-keychains -d user -s "$KEYCHAIN" "$HOME/Library/Keychains/login.keychain-db"
security unlock-keychain -p "$(cat "$CONFIG_DIR/signing/keychain-password")" "$KEYCHAIN"
security set-keychain-settings "$KEYCHAIN"

# ── Build (.app and updater archive; the DMG is made below with hdiutil,
#    because Tauri's DMG step needs Finder and fails over ssh) ──
export APPLE_SIGNING_IDENTITY="$IDENTITY"
TAURI_SIGNING_PRIVATE_KEY="$(cat "$CONFIG_DIR/updater2.key")"
TAURI_SIGNING_PRIVATE_KEY_PASSWORD="$(cat "$CONFIG_DIR/updater2.key.password")"
export TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PASSWORD

rm -rf "$BUNDLE_DIR/macos" "$BUNDLE_DIR/dmg" dist
pnpm tauri build --bundles app --config "$PWD/$RELEASE_CONFIG"

APP="$BUNDLE_DIR/macos/$APP_NAME.app"
TARBALL="$APP.tar.gz"
[[ -d "$APP" && -f "$TARBALL" && -f "$TARBALL.sig" ]] || die "build output is missing"

# ── Verify the build ───────────────────────────────────────
codesign --verify --deep --strict "$APP" || die "signature does not verify"
SIGNATURE_INFO="$(codesign -dvv "$APP" 2>&1)"
[[ "$SIGNATURE_INFO" == *"Authority=$IDENTITY"* ]] || die "not signed by $IDENTITY"
# macOS keeps API keys and permissions for the app that matches this requirement. It must stay
# the same in every release, or the user enters the keys and grants the permissions again.
CERT_SHA1="$(openssl x509 -in "$CONFIG_DIR/signing/cert.pem" -outform DER | shasum -a 1 | cut -d' ' -f1)"
REQUIREMENT="$(codesign -dr - "$APP" 2>&1)"
[[ "$REQUIREMENT" == *"identifier \"$BUNDLE_ID\" and certificate leaf = H\"$CERT_SHA1\""* ]] \
  || die "the designated requirement changed: $REQUIREMENT"
[[ "$(plutil -extract CFBundleIdentifier raw "$APP/Contents/Info.plist")" == "$BUNDLE_ID" ]] || die "wrong bundle id"
[[ "$(plutil -extract CFBundleShortVersionString raw "$APP/Contents/Info.plist")" == "$VERSION" ]] || die "wrong version in Info.plist"
# The frontend is compressed inside the binary: check the uncompressed Vite output too.
if grep -rqaE "ingest(\.[a-z]+)?\.sentry\.io|[0-9a-f]{32}@[a-z0-9.-]*sentry" dist "$APP/Contents/MacOS"; then
  die "a Sentry DSN is in the build"
fi
# The updater settings are compiled into the binary: they must be the fork's, never upstream's.
read -r UPDATE_URL UPDATE_PUBKEY < <(python3 -c '
import json, sys
updater = json.load(open(sys.argv[1]))["plugins"]["updater"]
print(updater["endpoints"][0], updater["pubkey"])' "$RELEASE_CONFIG")
[[ "$UPDATE_URL" == "https://github.com/$REPO/releases/latest/download/latest.json" ]] || die "wrong update URL in $RELEASE_CONFIG"
BINARY="$APP/Contents/MacOS/sayit"
grep -qaF "$UPDATE_URL" "$BINARY" || die "the binary does not contain the fork update URL"
grep -qaF "$UPDATE_PUBKEY" "$BINARY" || die "the binary does not contain the fork update public key"
if grep -qaF "chenjackle45/SayIt/releases" "$BINARY"; then
  die "the binary contains the upstream update URL"
fi
# The installed app accepts the update only when this public key verifies the archive.
VERIFY_DIR="$OUT/verify"
mkdir "$VERIFY_DIR"
printf '%s' "$UPDATE_PUBKEY" | base64 -D > "$VERIFY_DIR/updater.pub"
base64 -D < "$TARBALL.sig" > "$VERIFY_DIR/archive.minisig"
minisign -Vq -p "$VERIFY_DIR/updater.pub" -m "$TARBALL" -x "$VERIFY_DIR/archive.minisig" \
  || die "the update signature does not verify with the public key in the app"
echo "✓ signed, designated requirement, bundle id, version, update URL and key, update signature, no Sentry DSN"

# ── Release assets ─────────────────────────────────────────
ASSET_TARBALL="SayIt-Fork_${VERSION}_aarch64.app.tar.gz"
ASSET_DMG="SayIt-Fork_${VERSION}_aarch64.dmg"
mkdir "$OUT/dmg-root"
cp -R "$APP" "$OUT/dmg-root/"
ln -s /Applications "$OUT/dmg-root/Applications"
hdiutil create -quiet -volname "$APP_NAME" -srcfolder "$OUT/dmg-root" -ov -format UDZO "$OUT/$ASSET_DMG"
cp "$TARBALL" "$OUT/$ASSET_TARBALL"
cp "$CONFIG_DIR/signing/cert.pem" "$OUT/SayIt-Fork-signing-cert.pem"
python3 - "$VERSION" "$NOTES" "$(cat "$TARBALL.sig")" \
  "https://github.com/$REPO/releases/download/v$VERSION/$ASSET_TARBALL" "$OUT/latest.json" <<'PY'
import json, sys
from datetime import datetime, timezone
version, notes, signature, url, path = sys.argv[1:]
manifest = {
    "version": version,
    "notes": notes,
    "pub_date": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "platforms": {"darwin-aarch64": {"signature": signature, "url": url}},
}
with open(path, "w", encoding="utf-8") as f:
    json.dump(manifest, f, ensure_ascii=False, indent=2)
PY

# ── Commit, tag, publish ───────────────────────────────────
git add "$RELEASE_CONFIG"
git commit -q -m "Release v$VERSION"
COMMITTED=1
git tag "v$VERSION"
git push -q origin main
git push -q origin "v$VERSION"
if ! gh release create "v$VERSION" --repo "$REPO" --latest \
  --title "SayIt Fork v$VERSION" --notes "$NOTES" \
  "$OUT/$ASSET_DMG" "$OUT/$ASSET_TARBALL" "$OUT/latest.json" "$OUT/SayIt-Fork-signing-cert.pem"; then
  trap - EXIT
  security lock-keychain "$KEYCHAIN" 2>/dev/null || true
  die "the tag is pushed but the release failed; the assets are in $OUT: retry gh release create v$VERSION with them"
fi
echo "✓ released https://github.com/$REPO/releases/tag/v$VERSION"
