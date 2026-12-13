# 下载官方 Node LTS 运行时作为 Tauri externalBin sidecar。
# 来源：nodejs.org 官方 dist，版本固定，下载后用官方 SHASUMS256.txt 校验 SHA256。
# 产物：src-tauri/binaries/my-idea-node-x86_64-pc-windows-msvc.exe
# （Tauri externalBin 命名约定：<名字>-<target triple>.exe，打包后与主 exe 同目录、去掉后缀）
$ErrorActionPreference = 'Stop'

$NodeVersion = 'v22.12.0'   # 固定 LTS 版本，升级时改这里并重新校验
$BaseUrl = "https://nodejs.org/dist/$NodeVersion"
$NodeUrl = "$BaseUrl/win-x64/node.exe"
$SumsUrl = "$BaseUrl/SHASUMS256.txt"

$Root = Split-Path -Parent $PSScriptRoot
$BinDir = Join-Path $Root 'src-tauri\binaries'
$Dest = Join-Path $BinDir 'my-idea-node-x86_64-pc-windows-msvc.exe'

if (Test-Path $Dest) {
    Write-Host "已存在随包 Node，跳过下载：$Dest"
    & $Dest --version
    exit 0
}

New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
$Tmp = Join-Path $env:TEMP "my-idea-node-$NodeVersion.exe"
$TmpSums = Join-Path $env:TEMP "my-idea-node-$NodeVersion-SHASUMS256.txt"

try {
    Write-Host "正在从 nodejs.org 下载 Node $NodeVersion (win-x64)..."
    Invoke-WebRequest -Uri $NodeUrl -OutFile $Tmp -UseBasicParsing
    Invoke-WebRequest -Uri $SumsUrl -OutFile $TmpSums -UseBasicParsing
} catch {
    Write-Host "下载失败：$($_.Exception.Message)" -ForegroundColor Red
    Write-Host "请检查网络/代理后重试；也可以手动下载 $NodeUrl 放到：$Dest"
    exit 1
}

# 官方 SHASUMS256.txt 里 win-x64/node.exe 那一行的哈希
$Expected = $null
foreach ($line in Get-Content $TmpSums) {
    if ($line -match '^([0-9a-fA-F]{64})\s+\*?win-x64/node\.exe\s*$') { $Expected = $Matches[1].ToLower() }
}
if (-not $Expected) {
    Write-Host "SHASUMS256.txt 里没找到 win-x64/node.exe 的校验值，已中止（不使用未校验的二进制）。" -ForegroundColor Red
    exit 1
}
$Actual = (Get-FileHash -Path $Tmp -Algorithm SHA256).Hash.ToLower()
if ($Actual -ne $Expected) {
    Write-Host "SHA256 校验失败，已删除下载文件。" -ForegroundColor Red
    Write-Host "期望：$Expected"
    Write-Host "实际：$Actual"
    Remove-Item $Tmp -Force -ErrorAction SilentlyContinue
    exit 1
}
Write-Host "SHA256 校验通过。"

Move-Item -Path $Tmp -Destination $Dest -Force
Remove-Item $TmpSums -Force -ErrorAction SilentlyContinue
Write-Host "随包 Node 已就绪：$Dest"
& $Dest --version
