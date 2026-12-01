#!/bin/bash
# 编 Windows 桌面版 dodoer（x64，NSIS 安装包，没有代码签名证书），冒烟，打成发布用的文件。跑在公开镜像 desktop-windows.yml 的
# GitHub 托管 Windows 机器上（Git Bash）。macOS 的是 scripts/cowork-desktop-build.sh，两个脚本各管各的平台：那个一半是签名和 .app 的事。
# 方案和取舍：.cowork/design/desktop-windows.md、.cowork/journal/2026-12-01-desktop-windows-plan.md。
#
#   用法：scripts/cowork-desktop-build-windows.sh [full]（参数可省）
#        scripts/cowork-desktop-build-windows.sh smoke：只做冒烟（不编），对象是 dist/ 里已经打好的 dodoer-$VERSION-*-windows-x64-setup.exe
#   环境：VERSION（桌面版本号 1.Y.Z）、TAURI_SIGNING_PRIVATE_KEY（+ _PASSWORD，自动更新包的签名）；
#        GITHUB_OUTPUT 有就写 full_name / full_updater；SMOKE_LOG_DIR：冒烟时把 app 的日志拷到这里
#
# - 只出 NSIS：带 externalBin 时 MSI 打不出来（tauri-apps/tauri#14681）。按用户安装到 %LOCALAPPDATA%\dodoer，不要管理员权限
# - 自动更新：Windows 的 app 查 releases/latest/download/latest-windows-x64.json，不和 macOS 共用 latest.json
#   （那份只有一个 version、签名绑定版本号，Windows 包晚发或没编出来时放不进去；同 Intel 的 latest-x64.json）
# - 冒烟（scripts/cowork-desktop-smoke-windows.ps1）会在这台机器上装、启动、卸载 dodoer：只在用完就扔的机器上跑
#
# 经 beforeBuildCommand 编前端（out/）和 sidecar（src-tauri/binaries/）。清空 dist/，产物都在 dist/：
#   dodoer-<ver>-<sha8>-windows-x64-setup.exe(.sha256)   安装包
#   dodoer-<ver>-windows-x64-setup.exe(.sig)             自动更新包（同一个安装包，签名绑定版本号）← latest-windows-x64.json
set -euo pipefail

mode="${1:-full}"
: "${VERSION:?VERSION=1.Y.Z}"
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

fail() { echo "::error::$*" >&2; exit 1; }

releases=https://github.com/Tinghecui/dodoer-releases/releases/latest/download
configs=(--config src-tauri/tauri.jenny.conf.json --config src-tauri/tauri.cowork-desktop.conf.json)
[[ "$mode" == full || "$mode" == smoke ]] || fail "不认识的参数 ${mode}：只有 full 和 smoke"
prefix=dodoer
arch=x64
triple=x86_64-pc-windows-msvc
expect_endpoint="$releases/latest-windows-x64.json"
bundle="$root/src-tauri/target/release/bundle/nsis"

smoke() {
  local installer="$1"
  pwsh -NoProfile -File scripts/cowork-desktop-smoke-windows.ps1 \
    -Installer "$(cygpath -w "$installer")" -Version "$VERSION" -Endpoint "$expect_endpoint" \
    ${SMOKE_LOG_DIR:+-LogDir "$(cygpath -w "$SMOKE_LOG_DIR")"}
}

if [[ "$mode" == smoke ]]; then
  installer=$(ls dist/"$prefix-$VERSION"-*-windows-$arch-setup.exe 2>/dev/null) || true
  [[ $(printf '%s\n' "$installer" | grep -c .) == 1 ]] || { ls -la dist >&2 || true; fail "dist/ 里 $prefix-$VERSION-*-windows-$arch-setup.exe 要正好一个，现在：${installer:-没有}"; }
  echo "==> 冒烟 $installer"
  smoke "$installer"
  exit 0
fi

echo "==> tauri build（NSIS，版本 ${VERSION}）"
rm -rf "$bundle"
# 版本号和 Windows 的更新地址写进一个临时配置文件再叠上去，不写在命令行上：pnpm 在 Windows 上是 .cmd，JSON 里的引号过 cmd.exe 会被吃掉。
# 文件名不是 tauri.*.conf.json：check-desktop-editions.mjs 只认 configs=(…) 那一行叠的配置文件
mkdir -p src-tauri/target
override=src-tauri/target/desktop-windows.override.json
printf '{"version":"%s","plugins":{"updater":{"endpoints":["%s"]}}}\n' "$VERSION" "$expect_endpoint" > "$override"
# updater：让 bundle 里多出安装包的 .sig（createUpdaterArtifacts 在 tauri.cowork-desktop.conf.json 里开着）
pnpm tauri build --bundles nsis,updater "${configs[@]}" --config "$override"

echo "==> 静态检查"
for bin in codeg-server codeg-mcp codeg-cli codeg-computer-helper; do
  file="src-tauri/binaries/$bin-$triple.exe"
  [[ -f "$file" ]] || fail "$file 不在：prepare-sidecars 没编它"
  [[ $(stat -c %s "$file") -gt 1000000 ]] || fail "$file 是占位文件，prepare-sidecars 没编它"
done
installer=$(ls "$bundle"/*-setup.exe 2>/dev/null) || true
[[ $(printf '%s\n' "$installer" | grep -c .) == 1 ]] || { ls -la "$bundle" >&2 || true; fail "$bundle 里 *-setup.exe 要正好一个，现在：${installer:-没有}"; }
[[ "$(basename "$installer")" == *"$VERSION"* ]] || fail "安装包 $(basename "$installer") 的名字里没有版本号 $VERSION"
ls -la "$bundle"
# 发版安全：程序和前端里不能有 e2e 测试版的 WebdriverIO 插件（cargo feature e2e、NEXT_PUBLIC_CODEG_E2E）
bash scripts/check-no-e2e-bits.sh src-tauri/target/release/codeg.exe out

echo "==> 冒烟"
smoke "$installer"

echo "==> 打包，自动更新包重签（绑定版本号）"
name="$prefix-$VERSION-$(git rev-parse --short=8 HEAD)-windows-$arch-setup"
rm -rf dist && mkdir dist
cp "$installer" "dist/$name.exe"
# 在 dist 里算，.sha256 里只写文件名，下载后直接 `sha256sum -c` 就能核对
(cd dist && sha256sum "$name.exe" | tee "$name.exe.sha256")
# 自动更新包就是这个安装包：bundle 自己签的那份 .sig 不带版本号，app 开着 requireSignedVersion 会拒，用 --app-version 重签
upd="$prefix-$VERSION-windows-$arch-setup.exe"
cp "$installer" "dist/$upd"
pnpm tauri signer sign --app-version "$VERSION" "dist/$upd" >/dev/null
[[ -s "dist/$upd.sig" ]] || fail "没签出 dist/$upd.sig"
base64 -d < "dist/$upd.sig" | grep -aq "version:$VERSION" || fail "$upd.sig 里没有 version:$VERSION"
if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  echo "full_name=$name" >> "$GITHUB_OUTPUT"
  echo "full_updater=$upd" >> "$GITHUB_OUTPUT"
  echo "arch=$arch" >> "$GITHUB_OUTPUT"
fi
ls -la dist
echo "==> 完成：dist/$name.exe、dist/$upd"
