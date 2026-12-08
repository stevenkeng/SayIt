#!/bin/bash
# Fork release: bump the version, build, sign with the fork's self-signed certificate,
# and publish a GitHub release on stevenkeng/SayIt that the in-app updater reads.
#
# Run on the Mac mini (Apple Silicon), on main, with a clean tree:
#   scripts/release-fork.sh 0.22.0-fork.1 "What changed"
#
# Needs, outside the repo:
#   ~/.config/sayit-fork/updater.key                 updater private key (minisign, empty password)
#   ~/.config/sayit-fork/signing/keychain-password   password of the signing keychain
#   ~/.config/sayit-fork/signing/cert.pem            public certificate (attached to the release)
#   ~/Library/Keychains/sayit-fork-signing.keychain-db  holds "SayIt Fork Self-Signed"
set -euo pipefail

REPO="stevenkeng/SayIt"
CONFIG_DIR="$HOME/.config/sayit-fork"
KEYCHAIN="$HOME/Library/Keychains/sayit-fork-signing.keychain-db"
IDENTITY="SayIt Fork Self-Signed"
BUNDLE_ID="io.github.stevenkeng.sayit"

die() {
  echo "error: $*" >&2
  exit 1
}

VERSION="${1:-}"
NOTES="${2:-SayIt Fork v$VERSION}"
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+-fork\.[0-9]+$ ]] || die "usage: $0 X.Y.Z-fork.N [notes]"
[[ "$(uname -s)" == "Darwin" && "$(uname -m)" == "arm64" ]] || die "run this on the Apple Silicon Mac mini"

cd "$(git rev-parse --show-toplevel)"

# ── Checks before anything changes ─────────────────────────
[[ "$(git branch --show-current)" == "main" ]] || die "not on main"
[[ -z "$(git status --porcelain)" ]] || die "the tree is not clean"
git rev-parse -q --verify "refs/tags/v$VERSION" >/dev/null && die "tag v$VERSION exists"
git ls-remote --exit-code --tags origin "refs/tags/v$VERSION" >/dev/null 2>&1 && die "tag v$VERSION exists on origin"
[[ "$(git remote get-url --push origin)" == *"stevenkeng/SayIt"* ]] || die "origin does not push to $REPO"
if git remote | grep -qx upstream; then
  [[ "$(git remote get-url --push upstream)" == "DISABLED_no_push_to_upstream" ]] || die "upstream must not have a push URL"
fi

# Privacy: no crash reporting in fork builds. Sentry turns on only when a DSN is set at build time.
for name in VITE_SENTRY_DSN SENTRY_DSN SENTRY_AUTH_TOKEN; do
  [[ -z "${!name:-}" ]] || die "$name is set: unset it, fork builds send no crash reports"
done
for env_file in .env .env.local .env.production .env.production.local; do
  if [[ -f "$env_file" ]] && grep -q "SENTRY" "$env_file"; then
    die "$env_file mentions SENTRY: remove it"
  fi
done

for file in "$CONFIG_DIR/updater.key" "$CONFIG_DIR/signing/keychain-password" "$CONFIG_DIR/signing/cert.pem" "$KEYCHAIN"; do
  [[ -f "$file" ]] || die "missing $file"
done

# ── Version bump (tauri.conf.json is what Tauri and the updater read) ──
python3 - "$VERSION" <<'PY'
import json, sys
version = sys.argv[1]

def rewrite(path, change):
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    change(data)
    with open(path, "w", encoding="utf-8") as f:
        f.write(json.dumps(data, ensure_ascii=False, indent=2) + "\n")

def tauri(data):
    data["version"] = version
    mac = data["bundle"]["macOS"]
    mac["bundleVersion"] = str(int(mac.get("bundleVersion", "0")) + 1)

rewrite("src-tauri/tauri.conf.json", tauri)
rewrite("package.json", lambda data: data.__setitem__("version", version))
PY
git add src-tauri/tauri.conf.json package.json
git commit -q -m "Release v$VERSION"
git tag "v$VERSION"
echo "✓ version $VERSION committed and tagged"

# ── Build ──────────────────────────────────────────────────
security unlock-keychain -p "$(cat "$CONFIG_DIR/signing/keychain-password")" "$KEYCHAIN"
export APPLE_SIGNING_IDENTITY="$IDENTITY"
TAURI_SIGNING_PRIVATE_KEY="$(cat "$CONFIG_DIR/updater.key")"
export TAURI_SIGNING_PRIVATE_KEY
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""

pnpm install --frozen-lockfile
pnpm tauri build --bundles app,dmg

BUNDLE_DIR="src-tauri/target/release/bundle"
APP="$(find "$BUNDLE_DIR/macos" -maxdepth 1 -name '*.app' | head -1)"
TARBALL="$APP.tar.gz"
DMG="$(find "$BUNDLE_DIR/dmg" -maxdepth 1 -name '*.dmg' | head -1)"
[[ -d "$APP" && -f "$TARBALL" && -f "$TARBALL.sig" && -f "$DMG" ]] || die "build output is missing"

# ── Verify the build ───────────────────────────────────────
codesign --verify --deep --strict "$APP" || die "signature does not verify"
codesign -dv "$APP" 2>&1 | grep -q "Authority=$IDENTITY" || die "not signed by $IDENTITY"
[[ "$(plutil -extract CFBundleIdentifier raw "$APP/Contents/Info.plist")" == "$BUNDLE_ID" ]] || die "wrong bundle id"
[[ "$(plutil -extract CFBundleShortVersionString raw "$APP/Contents/Info.plist")" == "$VERSION" ]] || die "wrong version in Info.plist"
if grep -rqaE "ingest(\.[a-z]+)?\.sentry\.io" "$APP/Contents/MacOS"; then
  die "a Sentry DSN is in the binary"
fi
echo "✓ signed, bundle id, version, no Sentry DSN"

# ── Release assets ─────────────────────────────────────────
OUT="$(mktemp -d)"
ASSET_TARBALL="SayIt-Fork_${VERSION}_aarch64.app.tar.gz"
ASSET_DMG="SayIt-Fork_${VERSION}_aarch64.dmg"
cp "$TARBALL" "$OUT/$ASSET_TARBALL"
cp "$DMG" "$OUT/$ASSET_DMG"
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

# ── Publish ────────────────────────────────────────────────
git push -q origin main
git push -q origin "v$VERSION"
gh release create "v$VERSION" --repo "$REPO" --latest \
  --title "SayIt Fork v$VERSION" --notes "$NOTES" \
  "$OUT/$ASSET_DMG" "$OUT/$ASSET_TARBALL" "$OUT/latest.json" "$OUT/SayIt-Fork-signing-cert.pem"
rm -rf "$OUT"
echo "✓ released https://github.com/$REPO/releases/tag/v$VERSION"
