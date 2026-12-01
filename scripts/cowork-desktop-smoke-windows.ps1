# Windows 桌面包的冒烟：把安装包真的装上、起一次、卸掉。scripts/cowork-desktop-build-windows.sh 调它，
# 跑在公开镜像 desktop-windows.yml 的 GitHub 托管 Windows 机器上（用完就扔的机器：它会装、卸 dodoer，结束安装目录里的进程，
# 别在自己的电脑上跑）。要 PowerShell 7（pwsh）：文件是不带 BOM 的 UTF-8，Windows PowerShell 5.1 读中文会乱。
#
#   用法：pwsh -NoProfile -File scripts/cowork-desktop-smoke-windows.ps1 -Installer <setup.exe> -Version 1.Y.Z -Endpoint <更新清单地址> [-LogDir <目录>]
#
# 查的东西（没过就退出 1）：
#   1. 静默安装（/S）成功，安装目录里 codeg.exe 和四个 sidecar 都在、不是占位文件
#      （codeg-server 漏编时 build.rs 留一个空文件，app 悄悄退回内嵌模式，看不出来）
#   2. codeg.exe --desktop-edition：版本号、更新地址、更新公钥对，不是 e2e 测试版。release 版是 GUI 子系统、没有控制台，重定向了才有输出
#   3. codeg.exe --local-daemon-smoke：起 codeg-server.exe 子进程、/api/health、杀掉后自动重启、停掉后进程不在
#   4. 真的启动一次 app：出窗口、安装目录里的 codeg-server.exe 起来了，20 秒后都还活着
#   5. codeg:// 注册到了这次装的 codeg.exe（HKCU\Software\Classes\codeg，门户一键连接靠它）
#   6. 结束 app 后 codeg-server.exe 自己退出（靠 stdin 关闭；没退只警告：Windows 上没有 Job Object，见 .cowork/design/desktop-windows.md 风险 4）
#   7. 静默卸载，安装目录里的程序没了
# 门户链接 → 连上工作环境要一台真 Cowork，这里测不了，留给真机。
param(
  [Parameter(Mandatory = $true)][string]$Installer,
  [Parameter(Mandatory = $true)][string]$Version,
  [Parameter(Mandatory = $true)][string]$Endpoint,
  [string]$LogDir = ""
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$root = Split-Path -Parent $PSScriptRoot
$failures = 0
function Step([string]$msg) { Write-Host "==> $msg" }
function Fail([string]$msg) { Write-Host "::error::$msg"; $script:failures++ }
function Warn([string]$msg) { Write-Host "::warning::$msg" }
function Finish {
  if ($script:failures -gt 0) { Write-Host "冒烟没过：$($script:failures) 项"; exit 1 }
  Write-Host "冒烟通过"; exit 0
}

# 运行一个程序，拿退出码和输出。GUI 子系统的程序在控制台里直接跑不等它、也没有输出，所以自己接管道
function Invoke-Captured([string]$exe, [string]$arguments, [int]$timeoutSec, [hashtable]$environment = @{}) {
  $psi = [System.Diagnostics.ProcessStartInfo]::new($exe)
  $psi.Arguments = $arguments
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  foreach ($key in $environment.Keys) { $psi.Environment[$key] = $environment[$key] }
  $p = [System.Diagnostics.Process]::Start($psi)
  $out = $p.StandardOutput.ReadToEndAsync()
  $err = $p.StandardError.ReadToEndAsync()
  if (-not $p.WaitForExit($timeoutSec * 1000)) {
    $p.Kill($true)
    return @{ Code = -1; Out = $out.Result; Err = $err.Result; TimedOut = $true }
  }
  $p.WaitForExit()
  return @{ Code = $p.ExitCode; Out = $out.Result; Err = $err.Result; TimedOut = $false }
}

# 安装目录里跑着的程序（按路径认：这台机器上别处的同名程序不算）
function Get-Installed([string]$name, [string]$dir) {
  @(Get-Process -Name $name -ErrorAction SilentlyContinue | Where-Object {
      try { $_.Path -and $_.Path.StartsWith($dir, [System.StringComparison]::OrdinalIgnoreCase) } catch { $false }
    })
}

# Tauri 的 NSIS 安装包按用户装，卸载信息在 HKCU 的 Uninstall 下面，DisplayName 是产品名
function Get-UninstallEntry {
  Get-ChildItem "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall" -ErrorAction SilentlyContinue |
    ForEach-Object { Get-ItemProperty $_.PSPath } |
    Where-Object { $_.PSObject.Properties["DisplayName"] -and $_.DisplayName -eq "dodoer" } |
    Select-Object -First 1
}

if (-not (Test-Path -LiteralPath $Installer -PathType Leaf)) { Fail "没有安装包 $Installer"; Finish }
$Installer = (Resolve-Path -LiteralPath $Installer).Path
if ($LogDir) { New-Item -ItemType Directory -Force -Path $LogDir | Out-Null }

# --- 1. 安装 -----------------------------------------------------------------
Step "静默安装 $(Split-Path -Leaf $Installer)"
$install = Start-Process -FilePath $Installer -ArgumentList "/S" -Wait -PassThru
if ($install.ExitCode -ne 0) { Fail "安装包退出码 $($install.ExitCode)"; Finish }

$entry = Get-UninstallEntry
$dir = Join-Path $env:LOCALAPPDATA "dodoer"
if ($entry -and $entry.PSObject.Properties["InstallLocation"] -and $entry.InstallLocation) {
  $dir = $entry.InstallLocation.Trim('"')
} else {
  Warn "注册表里没找到 dodoer 的卸载信息，按默认目录 $dir 找"
}
Write-Host "安装目录：$dir"
if (-not (Test-Path -LiteralPath $dir -PathType Container)) { Fail "安装目录 $dir 不存在"; Finish }
Get-ChildItem -LiteralPath $dir | Format-Table Name, Length -AutoSize | Out-String | Write-Host

$app = Join-Path $dir "codeg.exe"
foreach ($bin in "codeg.exe", "codeg-server.exe", "codeg-mcp.exe", "codeg-cli.exe", "codeg-computer-helper.exe") {
  $file = Join-Path $dir $bin
  if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { Fail "$bin 不在安装目录里"; continue }
  $size = (Get-Item -LiteralPath $file).Length
  if ($size -lt 1000000) { Fail "$bin 只有 $size 字节：是占位文件，prepare-sidecars 没编它" }
}
if (-not (Test-Path -LiteralPath (Join-Path $dir "web\index.html") -PathType Leaf)) {
  Warn "安装目录里没有 web\index.html（前端资源），本机 daemon 的网页会打不开"
}
if ($failures -gt 0) { Finish }

# --- 2. 包自己说它是哪一版、从哪更新 -------------------------------------------
Step "codeg.exe --desktop-edition"
$edition = Invoke-Captured $app "--desktop-edition" 60
Write-Host $edition.Out
if ($edition.Code -ne 0 -or -not $edition.Out.Trim()) {
  Fail "--desktop-edition 退出码 $($edition.Code)、输出为空或超时：$($edition.Err)"
} else {
  $report = $edition.Out.Trim() | ConvertFrom-Json
  $pubkey = (Get-Content -Raw -LiteralPath (Join-Path $root "src-tauri/tauri.cowork-desktop.conf.json") | ConvertFrom-Json).plugins.updater.pubkey
  $endpoints = @($report.updaterEndpoints)
  if ($report.edition -ne "full") { Fail "包说自己是 $($report.edition)，要的是 full" }
  if ($report.version -ne $Version) { Fail "包里的版本 $($report.version) 不是 $Version" }
  if ($endpoints.Count -ne 1 -or $endpoints[0] -ne $Endpoint) { Fail "updater endpoints 是 $($endpoints -join '、')，要的是 $Endpoint" }
  if ($report.e2e -ne $false) { Fail "包是 e2e 测试版（e2e=$($report.e2e)）" }
  if ($report.updaterPubkey -ne $pubkey) { Fail "更新公钥不是 tauri.cowork-desktop.conf.json 里的那把" }
  if ($report.identifier -ne "app.codeg") { Fail "identifier 是 $($report.identifier)，要的是 app.codeg" }
}

# --- 3. 自带的 codeg-server 子进程 --------------------------------------------
Step "codeg.exe --local-daemon-smoke"
$daemon = Invoke-Captured $app "--local-daemon-smoke" 240
Write-Host $daemon.Out
Write-Host $daemon.Err
if ($daemon.TimedOut) { Fail "--local-daemon-smoke 240 秒没跑完" }
elseif ($daemon.Code -ne 0) { Fail "--local-daemon-smoke 退出码 $($daemon.Code)" }

# --- 4. 真的启动一次 -----------------------------------------------------------
# 遥测关掉：这台机器不是谁在用 app。数据目录是这台机器自己的 %APPDATA%\app.codeg，机器用完就扔
Step "启动 app，等窗口和本机 daemon"
$env:CODEG_TELEMETRY = "off"
$main = Start-Process -FilePath $app -PassThru
$null = $main.Handle # 现在就拿住句柄，不然进程退出以后读不到退出码
$deadline = (Get-Date).AddSeconds(90)
$window = $false
$server = $false
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Seconds 2
  if ($main.HasExited) { break }
  $main.Refresh()
  if ($main.MainWindowHandle -ne [IntPtr]::Zero) { $window = $true }
  if (@(Get-Installed "codeg-server" $dir).Count -gt 0) { $server = $true }
  if ($window -and $server) { break }
}
if ($main.HasExited) {
  Fail "app 启动后自己退出了（退出码 $($main.ExitCode)）"
} else {
  if (-not $window) { Fail "90 秒内没出窗口" } else { Write-Host "窗口出来了：$($main.MainWindowTitle)" }
  if (-not $server) { Fail "90 秒内安装目录里的 codeg-server.exe 没起来（app 退回内嵌模式了？）" }
  Start-Sleep -Seconds 20
  if ($main.HasExited) { Fail "app 开着 20 秒后退出了（退出码 $($main.ExitCode)）" }
  elseif ($server -and @(Get-Installed "codeg-server" $dir).Count -eq 0) { Fail "codeg-server.exe 起来以后 20 秒内没了" }
  else { Write-Host "20 秒后 codeg.exe（pid $($main.Id)）和 codeg-server.exe 都还在" }
}
if ($LogDir) {
  # app 自己的日志在数据目录里，带出去方便看启动时发生了什么
  $data = Join-Path $env:APPDATA "app.codeg"
  foreach ($logs in (Join-Path $data "logs"), (Join-Path $env:LOCALAPPDATA "app.codeg\logs")) {
    if (Test-Path -LiteralPath $logs) { Copy-Item -Recurse -Force -LiteralPath $logs -Destination (Join-Path $LogDir "app-logs") -ErrorAction SilentlyContinue }
  }
}

# --- 5. codeg:// ---------------------------------------------------------------
Step "codeg:// 的注册"
$command = $null
try { $command = (Get-ItemProperty -LiteralPath "HKCU:\Software\Classes\codeg\shell\open\command" -ErrorAction Stop)."(default)" } catch {}
if (-not $command) { Fail "HKCU\Software\Classes\codeg\shell\open\command 没有：codeg:// 链接（门户一键连接）打不开 app" }
elseif ($command -notlike "*$app*") { Fail "codeg:// 指的不是这次装的 codeg.exe：$command" }
else { Write-Host "codeg:// → $command" }

# --- 6. 结束 app，子进程跟着退 --------------------------------------------------
Step "结束 app"
if (-not $main.HasExited) { $main.Kill() ; $main.WaitForExit(15000) | Out-Null }
$deadline = (Get-Date).AddSeconds(40)
while ((Get-Date) -lt $deadline -and @(Get-Installed "codeg-server" $dir).Count -gt 0) { Start-Sleep -Seconds 2 }
$left = @(foreach ($name in "codeg", "codeg-server", "codeg-mcp", "codeg-computer-helper") { Get-Installed $name $dir })
if ($left.Count -gt 0) {
  Warn "app 被结束 40 秒后还有进程留着：$(($left | ForEach-Object { "$($_.Name)($($_.Id))" }) -join '、')"
  $left | ForEach-Object { try { $_.Kill($true) } catch {} }
  Start-Sleep -Seconds 2
} else {
  Write-Host "codeg-server.exe 跟着退出了"
}

# --- 7. 卸载 -------------------------------------------------------------------
Step "静默卸载"
$uninstaller = Join-Path $dir "uninstall.exe"
if (-not (Test-Path -LiteralPath $uninstaller -PathType Leaf)) {
  Fail "安装目录里没有 uninstall.exe"
} else {
  # NSIS 的卸载程序把自己拷到临时目录再跑，原来那个马上返回，所以等文件消失而不是等进程
  Start-Process -FilePath $uninstaller -ArgumentList "/S" -Wait
  $deadline = (Get-Date).AddSeconds(90)
  while ((Get-Date) -lt $deadline -and (Test-Path -LiteralPath $app)) { Start-Sleep -Seconds 2 }
  if (Test-Path -LiteralPath $app) { Fail "卸载 90 秒后 codeg.exe 还在" }
  elseif (Test-Path -LiteralPath $dir) {
    Warn "卸载后安装目录还在：$((Get-ChildItem -LiteralPath $dir -Recurse -File | Select-Object -First 10 | ForEach-Object { $_.Name }) -join '、')"
  } else { Write-Host "安装目录清干净了" }
  if (Get-UninstallEntry) { Warn "卸载后注册表里还有 dodoer 的卸载信息" }
}

Finish
