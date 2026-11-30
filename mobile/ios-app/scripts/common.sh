# testflight.sh 和 device.sh 共用：读设置、生成 Xcode 工程。用 source 引入，不单独跑。
#
# 设置来自环境变量或 ~/.config/coteam-ios/env（不进 Git）：
#   COTEAM_TEAM_ID   Apple 开发者 Team ID
#   ASC_KEY_ID       App Store Connect API key id
#   ASC_ISSUER_ID    App Store Connect API issuer id
#   ASC_KEY_PATH     key 文件；默认 ~/.appstoreconnect/private_keys/AuthKey_<ASC_KEY_ID>.p8
#   COTEAM_BUILD     构建号；默认是 UTC 时间 yymmddHHMM，每次上传都是新的
# 签名用这个 API key（Xcode 用它自己建证书和描述文件），Xcode 不用登录账号。
# 要求：Xcode、XcodeGen（brew install xcodegen）。

cd "$(dirname "$0")/.."
die() { echo "error: $*" >&2; exit 1; }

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
command -v xcodegen >/dev/null || die "XcodeGen is not installed (brew install xcodegen)"

bundle_id=ai.coteam.app
build="${COTEAM_BUILD:-$(date -u +%y%m%d%H%M)}"
commit=$(git rev-parse --short=9 HEAD 2>/dev/null || echo unknown)

# 工程每次按 project.yml 重新生成
xcodegen generate --quiet

# xcodebuild 签名要的参数：自动签名，缺证书、描述文件时用 API key 去建
signing=(
  DEVELOPMENT_TEAM="$COTEAM_TEAM_ID"
  -allowProvisioningUpdates
  -authenticationKeyPath "$key"
  -authenticationKeyID "$ASC_KEY_ID"
  -authenticationKeyIssuerID "$ASC_ISSUER_ID"
)

# 核对包里的应用编号和构建号。参数：.app 目录
check_app() {
  local plist="$1/Info.plist" got_id got_build
  got_id=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$plist")
  got_build=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$plist")
  [[ "$got_id" == "$bundle_id" ]] || die "bundle id is $got_id, expected $bundle_id"
  [[ "$got_build" == "$build" ]] || die "build number is $got_build, expected $build"
}
