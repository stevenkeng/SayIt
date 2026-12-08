#!/bin/bash
# Fork release: build, sign with the fork's self-signed certificate, check the bundle,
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
if git remote | grep -qx upstream; then
  [[ "$(git remote get-url --push upstream)" == "DISABLED_no_push_to_upstream" ]] || die "upstream must not have a push URL"
fi
git fetch -q origin
git merge-base --is-ancestor origin/main HEAD || die "local main is behind origin/main: pull first"
git rev-parse -q --verify "refs/tags/v$VERSION" >/dev/null && die "tag v$VERSION exists"
git ls-remote --exit-code --tags origin "refs/tags/v$VERSION" >/dev/null 2>&1 && die "tag v$VERSION exists on origin"
gh auth status >/dev/null 2>&1 || die "gh is not signed in"

# Privacy: no crash reporting in fork builds. Sentry turns on only when a DSN is set at build time.
if env | grep -qi "^[A-Z_]*SENTRY[A-Z_]*="; then
  die "a SENTRY variable is set in the environment: unset it"
fi
for env_file in .env*; do
  if [[ -f "$env_file" ]] && grep -qi "SENTRY" "$env_file"; then
    die "$env_file mentions SENTRY: remove it"
  fi
done

for file in "$CONFIG_DIR/updater2.key" "$CONFIG_DIR/updater2.key.password" "$CONFIG_DIR/signing/keychain-password" "$CONFIG_DIR/signing/cert.pem" "$KEYCHAIN"; do
  [[ -f "$file" ]] || die "missing $file"
done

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
security set-keychain-settings "$KEYCHAIN"
security unlock-keychain -p "$(cat "$CONFIG_DIR/signing/keychain-password")" "$KEYCHAIN"

# ── Build (.app and updater archive; the DMG is made below with hdiutil,
#    because Tauri's DMG step needs Finder and fails over ssh) ──
export APPLE_SIGNING_IDENTITY="$IDENTITY"
TAURI_SIGNING_PRIVATE_KEY="$(cat "$CONFIG_DIR/updater2.key")"
TAURI_SIGNING_PRIVATE_KEY_PASSWORD="$(cat "$CONFIG_DIR/updater2.key.password")"
export TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PASSWORD

rm -rf "$BUNDLE_DIR/macos" "$BUNDLE_DIR/dmg" dist
pnpm install --frozen-lockfile
pnpm tauri build --bundles app --config "$PWD/$RELEASE_CONFIG"

APP="$BUNDLE_DIR/macos/$APP_NAME.app"
TARBALL="$APP.tar.gz"
[[ -d "$APP" && -f "$TARBALL" && -f "$TARBALL.sig" ]] || die "build output is missing"

# ── Verify the build ───────────────────────────────────────
codesign --verify --deep --strict "$APP" || die "signature does not verify"
codesign -dvv "$APP" 2>&1 | grep -q "Authority=$IDENTITY" || die "not signed by $IDENTITY"
[[ "$(plutil -extract CFBundleIdentifier raw "$APP/Contents/Info.plist")" == "$BUNDLE_ID" ]] || die "wrong bundle id"
[[ "$(plutil -extract CFBundleShortVersionString raw "$APP/Contents/Info.plist")" == "$VERSION" ]] || die "wrong version in Info.plist"
# The frontend is compressed inside the binary: check the uncompressed Vite output too.
if grep -rqaE "ingest(\.[a-z]+)?\.sentry\.io|[0-9a-f]{32}@[a-z0-9.-]*sentry" dist "$APP/Contents/MacOS"; then
  die "a Sentry DSN is in the build"
fi
echo "✓ signed, bundle id, version, no Sentry DSN"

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
