#!/bin/bash
# coteam iOS 壳：编一个开发版，装到连着这台 Mac 的 iPhone 上并打开。
#
#   scripts/device.sh                 只有一台设备时自动选
#   scripts/device.sh <设备 UDID>      xcrun devicectl list devices 里看
#
# 设置见 common.sh。设备要已经在开发者账号里登记过。
set -euo pipefail
source "$(dirname "$0")/common.sh"

device="${1:-}"
if [[ -z "$device" ]]; then
  list=$(mktemp)
  xcrun devicectl list devices --json-output "$list" >/dev/null
  device=$(/usr/bin/python3 -c 'import json,sys
ds=[d for d in json.load(open(sys.argv[1]))["result"]["devices"]
    if d.get("hardwareProperties",{}).get("platform")=="iOS"
    and d.get("connectionProperties",{}).get("pairingState")=="paired"]
print(ds[0]["hardwareProperties"]["udid"] if len(ds)==1 else "")' "$list")
  rm -f "$list"
  [[ -n "$device" ]] || die "pass the device UDID (xcrun devicectl list devices)"
fi
echo "==> coteam iOS dev build $build ($commit) for $device"

xcodebuild -project coteam.xcodeproj -scheme coteam -configuration Debug \
  -destination 'generic/platform=iOS' -derivedDataPath build/device \
  CURRENT_PROJECT_VERSION="$build" "${signing[@]}" -quiet build

app=build/device/Build/Products/Debug-iphoneos/coteam.app
check_app "$app"
xcrun devicectl device install app --device "$device" "$app"
xcrun devicectl device process launch --device "$device" --terminate-existing "$bundle_id"
