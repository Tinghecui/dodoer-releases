#!/bin/bash
# coteam iOS 壳：在一台装了 Xcode 的 Mac 上打包并上传 TestFlight。
#
#   scripts/testflight.sh              打包、导出、上传
#   scripts/testflight.sh --no-upload  导出 .ipa 就停
#
# 不提交、不打 tag、不推送。Xcode 工程（gen/apple）不在 Git 里，每次由
# `tauri ios init` 按 tauri.conf.json 重新生成，图标取桌面端的 src-tauri/icons/icon.svg。
#
# 设置来自环境变量或 ~/.config/coteam-ios/env（不进 Git）：
#   COTEAM_TEAM_ID   Apple 开发者 Team ID
#   ASC_KEY_ID       App Store Connect API key id
#   ASC_ISSUER_ID    App Store Connect API issuer id
#   ASC_KEY_PATH     key 文件；默认 ~/.appstoreconnect/private_keys/AuthKey_<ASC_KEY_ID>.p8
#   COTEAM_BUILD     构建号；默认是 UTC 时间 yymmddHHMM，每次上传都是新的
# 签名和上传都用这个 API key（Xcode 用它自己建发布证书和描述文件），Xcode 不用登录账号。
#
# 要求：Xcode、Node、CocoaPods（brew install cocoapods）、rustup（会按仓库的
# rust-toolchain.toml 装工具链，这里补上 iOS 目标）。
set -euo pipefail

cd "$(dirname "$0")/.."
die() { echo "error: $*" >&2; exit 1; }

upload=1
[[ "${1:-}" == "--no-upload" ]] && upload=0

env_file="$HOME/.config/coteam-ios/env"
# shellcheck disable=SC1090
[[ -f "$env_file" ]] && source "$env_file"
: "${COTEAM_TEAM_ID:?set COTEAM_TEAM_ID (or put it in $env_file)}"
: "${ASC_KEY_ID:?set ASC_KEY_ID}"
: "${ASC_ISSUER_ID:?set ASC_ISSUER_ID}"
key="${ASC_KEY_PATH:-$HOME/.appstoreconnect/private_keys/AuthKey_${ASC_KEY_ID}.p8}"
[[ -f "$key" ]] || die "API key file not found: $key"

# xcode-select 可能还指着命令行工具；这样用 Xcode 不需要 sudo
if [[ -z "${DEVELOPER_DIR:-}" && "$(xcode-select -p 2>/dev/null)" != *Xcode*.app* ]]; then
  export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
fi
export LANG="${LANG:-en_US.UTF-8}"
# shellcheck disable=SC1091
[[ -f "$HOME/.cargo/env" ]] && source "$HOME/.cargo/env"
command -v cargo >/dev/null || die "cargo is not installed (https://rustup.rs)"
command -v npm >/dev/null || die "npm is not installed"
command -v pod >/dev/null || die "CocoaPods is not installed (brew install cocoapods)"

bundle_id=ai.coteam.app
build="${COTEAM_BUILD:-$(date -u +%y%m%d%H%M)}"
commit=$(git rev-parse --short=9 HEAD 2>/dev/null || echo unknown)
echo "==> coteam iOS shell build $build ($commit)"

rustup target add aarch64-apple-ios >/dev/null
npm ci --no-audit --no-fund

# Tauri 的签名和上传环境变量
export APPLE_DEVELOPMENT_TEAM="$COTEAM_TEAM_ID"
export APPLE_API_KEY="$ASC_KEY_ID" APPLE_API_ISSUER="$ASC_ISSUER_ID" APPLE_API_KEY_PATH="$key"

# 工程每次重新生成，保证和 tauri.conf.json / Info.ios.plist 一致
rm -rf gen/apple
npm run tauri -- ios init --ci

# `tauri ios init` 放进去的是 Tauri 自己的图标，换成 coteam 的。iOS 图标不能有透明，
# 用图标底板的颜色铺满。
icons=$(mktemp -d)
trap 'rm -rf "$icons"' EXIT
npm run tauri -- icon ../../src-tauri/icons/icon.svg --ios-color '#fafaf7' -o "$icons"
appiconset=gen/apple/Assets.xcassets/AppIcon.appiconset
[[ -d "$appiconset" && -d "$icons/ios" ]] || die "icon directories missing"
cp "$icons"/ios/*.png "$appiconset"/
# 生成的 PNG 还带着透明通道（虽然每个像素都不透明），App Store Connect 不收
# （90717 Invalid large app icon）：过一遍 JPEG 把通道去掉。
for png in "$appiconset"/*.png; do
  sips -s format jpeg -s formatOptions 100 "$png" --out "$icons/flat.jpg" >/dev/null
  sips -s format png "$icons/flat.jpg" --out "$png" >/dev/null
done

npm run tauri -- ios build --ci --target aarch64 --export-method app-store-connect \
  --config "{\"bundle\":{\"iOS\":{\"bundleVersion\":\"$build\"}}}"

ipa=$(ls gen/apple/build/arm64/*.ipa 2>/dev/null | head -1 || true)
[[ -n "$ipa" ]] || die "no .ipa in gen/apple/build/arm64"
plist=$(mktemp)
unzip -p "$ipa" 'Payload/*.app/Info.plist' >"$plist"
got_id=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$plist")
got_build=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$plist")
rm -f "$plist"
[[ "$got_id" == "$bundle_id" ]] || die "the ipa's bundle id is $got_id, expected $bundle_id"
[[ "$got_build" == "$build" ]] || die "the ipa's build number is $got_build, expected $build"
echo "==> exported $ipa"

if [[ "$upload" == 0 ]]; then
  echo "==> --no-upload: not sent to App Store Connect"
  exit 0
fi
# altool 有时在发第一个字节之前就卡住不返回（2026-11-18 两次）：5 分钟后杀掉重试。
uploaded=0
for try in 1 2 3; do
  xcrun altool --upload-app -f "$ipa" -t ios --apiKey "$ASC_KEY_ID" --apiIssuer "$ASC_ISSUER_ID" &
  pid=$!
  ( sleep 300; kill "$pid" 2>/dev/null ) &
  watch=$!
  if wait "$pid"; then uploaded=1; fi
  kill "$watch" 2>/dev/null || true
  [[ "$uploaded" == 1 ]] && break
  echo "==> upload try $try did not finish"
done
[[ "$uploaded" == 1 ]] || die "the upload failed three times; the .ipa is at $ipa"
echo "==> uploaded build $build; it shows in TestFlight once Apple has processed it"
