# my-idea 一键打 Windows 安装包（NSIS .exe + MSI）。
# 前置（一次性）：Node.js 20+、Git for Windows、Rust stable-msvc、MSVC C++ 生成工具、WebView2（Win11 自带）。
# 用法：在项目根目录 PowerShell 里运行  .\build-installer.ps1
#       若被执行策略拦：powershell -ExecutionPolicy Bypass -File .\build-installer.ps1
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

function Step($msg) { Write-Host "`n=== $msg ===" -ForegroundColor Cyan }
function Fail($msg, $hint) {
    Write-Host "`n构建停在这里：$msg" -ForegroundColor Red
    if ($hint) { Write-Host $hint -ForegroundColor Yellow }
    exit 1
}
function Has($cmd) { return [bool](Get-Command $cmd -ErrorAction SilentlyContinue) }

Step '1/6 检查 Node / npm'
if (-not (Has node)) { Fail '没找到 node' '装 Node.js 22 LTS：https://nodejs.org 或 winget install OpenJS.NodeJS.LTS，装完重开 PowerShell。' }
if (-not (Has npm))  { Fail '没找到 npm' 'npm 随 Node 一起装，重装 Node.js LTS 后重开 PowerShell。' }
node --version; npm --version

Step '2/6 检查 Rust（MSVC 工具链）'
if (-not (Has rustc) -or -not (Has cargo)) {
    Fail '没找到 rustc/cargo' "一次性安装：winget install --id Rustlang.Rustup；然后 rustup default stable-msvc；重开 PowerShell 再跑本脚本。"
}
rustc --version; cargo --version
if (-not (Has rustup)) { Fail '没找到 rustup' '用 rustup 管理工具链：winget install --id Rustlang.Rustup，然后 rustup default stable-msvc。' }
$toolchain = (rustup show active-toolchain 2>$null)
Write-Host "当前工具链：$toolchain"
if ($toolchain -notmatch 'msvc') {
    Fail 'Rust 不是 MSVC 工具链' '执行 rustup default stable-msvc 后重开 PowerShell。GNU/MinGW 工具链打不了 Tauri Windows 包。'
}

Step '3/6 检查 MSVC C++ 生成工具与 WebView2（提示项）'
# link.exe 在 PATH 里通常找不到（要靠 VS 环境），这里只做软提示，真正缺失会在 tauri build 时报错
$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
if (Test-Path $vswhere) {
    $vs = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath 2>$null
    if ($vs) { Write-Host "已检测到 MSVC C++ 工具：$vs" }
    else { Write-Host '警告：没检测到 MSVC C++ 生成工具，构建大概率失败。装 Visual Studio Build Tools 并勾选「使用 C++ 的桌面开发」。' -ForegroundColor Yellow }
} else {
    Write-Host '警告：没找到 Visual Studio Installer，无法确认 MSVC。构建失败时先装 Build Tools 并勾选「使用 C++ 的桌面开发」。' -ForegroundColor Yellow
}
$wv2 = Get-AppxPackage -Name 'Microsoft.WebView2Runtime' -ErrorAction SilentlyContinue
if ($wv2) { Write-Host "WebView2 Runtime 已安装：$($wv2.Version)" }
else { Write-Host '提示：没检测到 WebView2 Runtime（Win11 一般自带）。安装包已配置 downloadBootstrapper，目标机器缺失时安装器会引导下载。' -ForegroundColor Yellow }

Step '4/6 安装前端依赖（npm install）'
npm install
if ($LASTEXITCODE -ne 0) { Fail 'npm install 失败' '看上方报错；常见是网络/代理问题，换源或开代理后重跑。' }

Step '5/6 准备随包 Node 运行时（externalBin）'
& powershell -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'scripts\fetch-node-sidecar.ps1')
if ($LASTEXITCODE -ne 0) { Fail '随包 Node 下载失败' '检查网络；或按脚本提示手动把官方 node.exe 放到 src-tauri\binaries\my-idea-node-x86_64-pc-windows-msvc.exe。' }

Step '6/6 打包（tauri build，首次编译 Rust 依赖较慢）'
npm run tauri build
if ($LASTEXITCODE -ne 0) {
    Fail 'tauri build 失败' @'
速查：
- linker 'link.exe' not found → 没装 MSVC C++ 生成工具，或 Rust 不是 msvc 工具链（rustup default stable-msvc）
- failed to run light.exe → 打 MSI 缺 VBSCRIPT：设置→应用→可选功能→启用 VBSCRIPT；或先只打 exe：npm run tauri build -- --bundles nsis
- 图标报错 → 确认 src-tauri\icons\icon.ico 存在
- externalBin 找不到 → 重跑 scripts\fetch-node-sidecar.ps1
把完整报错发回来即可定位。
'@
}

$bundle = Join-Path $PSScriptRoot 'src-tauri\target\release\bundle'
Write-Host "`n打包成功，安装包在：" -ForegroundColor Green
Get-ChildItem -Recurse $bundle -Include *.exe, *.msi | ForEach-Object {
    Write-Host ("  {0}  ({1:N1} MB)" -f $_.FullName, ($_.Length / 1MB))
}
Write-Host '双击 nsis 里的 *-setup.exe 安装即可（未签名，SmartScreen 拦截时点「更多信息→仍要运行」）。'
Invoke-Item $bundle
