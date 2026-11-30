#!/bin/bash
# coteam iOS 壳：在一台装了 Xcode 的 Mac 上打包并上传 TestFlight。
#
#   scripts/testflight.sh              打包、导出、上传
#   scripts/testflight.sh --no-upload  导出 .ipa 就停
#
# 不提交、不打 tag、不推送。设置见 common.sh。
set -euo pipefail
source "$(dirname "$0")/common.sh"

upload=1
[[ "${1:-}" == "--no-upload" ]] && upload=0
echo "==> coteam iOS build $build ($commit)"

archive=build/coteam.xcarchive
export_dir=build/export
rm -rf "$archive" "$export_dir"

xcodebuild -project coteam.xcodeproj -scheme coteam -configuration Release \
  -destination 'generic/platform=iOS' -archivePath "$archive" \
  CURRENT_PROJECT_VERSION="$build" "${signing[@]}" -quiet archive
check_app "$archive/Products/Applications/coteam.app"

options=$(mktemp)
trap 'rm -f "$options"' EXIT
cat >"$options" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key><string>app-store-connect</string>
  <key>teamID</key><string>$COTEAM_TEAM_ID</string>
  <key>signingStyle</key><string>automatic</string>
  <key>destination</key><string>export</string>
</dict>
</plist>
EOF
xcodebuild -exportArchive -archivePath "$archive" -exportPath "$export_dir" \
  -exportOptionsPlist "$options" "${signing[@]:1}" -quiet

ipa="$export_dir/coteam.ipa"
[[ -f "$ipa" ]] || die "no .ipa at $ipa"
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
