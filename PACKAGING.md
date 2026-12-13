# my-idea Tauri 打包详细教程（Windows）

目标：打出可直接安装运行的桌面安装包（NSIS `.exe` + MSI `.msi`），装完双击就能用，git 提交/合并/LSP 跳转全部可用——应用会自己拉起随包的 Node 服务，不用再手动开任何东西。

项目已备好：Tauri 配置（`src-tauri/tauri.conf.json`，bundle 已开启）、H1 定稿 logo 全套图标（`src-tauri/icons/`）、随包 Node 下载脚本、一键构建脚本 `build-installer.ps1`。你只需要装一次性环境，然后跑一个脚本。

---

## 第 0 步：准备项目
1. 解压最新版项目包到**纯英文、无空格**路径，例如 `D:\work\my-idea`（中文路径容易让 Rust/Node 工具链抽风）。
2. 确认根目录有：`build-installer.ps1`、`src-tauri\`、`server\`、`assets\logo.png`。

## 第 1 步：装一次性环境（约 20–40 分钟，只装一次）

打开 PowerShell，逐条执行：

### 1.1 Node.js（已有可跳过）
```powershell
node -v
```
没版本号就装：
```powershell
winget install OpenJS.NodeJS.LTS
```

### 1.2 Rust（必须是 MSVC 版）
```powershell
winget install --id Rustlang.Rustup
rustup default stable-msvc
```
装完**关掉 PowerShell 重开**，验证：
```powershell
rustc --version
cargo --version
rustup show active-toolchain
```
最后一行应包含 `msvc`。如果是 `gnu`，再执行一次 `rustup default stable-msvc`。GNU/MinGW 工具链打不了 Tauri Windows 包。

### 1.3 MSVC C++ 生成工具
装 Visual Studio Build Tools（免费，不用装完整 VS）：
- 下载：https://visualstudio.microsoft.com/zh-hans/visual-cpp-build-tools/
- 安装时勾选工作负载 **「使用 C++ 的桌面开发」**（含 MSVC 编译器 + Windows SDK）。
- 这是 Rust 在 Windows 上链接必需的，缺了会报 `linker 'link.exe' not found`。

### 1.4 WebView2
Win11 自带，Win10 一般也有。检查：
```powershell
Get-AppxPackage -Name "Microsoft.WebView2Runtime"
```
有输出即可。没有就装微软 Evergreen 引导程序；另外安装包已配置 `downloadBootstrapper`，目标机器缺 WebView2 时安装器会引导下载。

### 1.5 Git for Windows
应用运行时调系统 git，你机器上已有即可：
```powershell
git --version
```

## 第 2 步：一键打包
在项目根目录打开 PowerShell：
```powershell
.\build-installer.ps1
```
如果被执行策略拦：
```powershell
powershell -ExecutionPolicy Bypass -File .\build-installer.ps1
```

脚本会依次做 6 步，中文输出，停在哪步就看哪步提示：
1. 检查 Node/npm
2. 检查 Rust 是 MSVC 工具链
3. 检查 MSVC C++ 工具与 WebView2（提示项）
4. `npm install` 装前端与语言服务器依赖
5. 下载官方 Node v22.12.0 运行时作为随包服务（从 nodejs.org 下载并校验 SHA256，放到 `src-tauri\binaries\`；已存在则跳过）
6. `npm run tauri build` 正式打包

**首次打包慢是正常的**：Rust 依赖要全量编译，十几分钟甚至更久，风扇狂转别慌；之后增量构建快很多。

## 第 3 步：拿安装包
成功后脚本会自动打开产物目录：
```
src-tauri\target\release\bundle\
├─ nsis\my-idea_1.2.0_x64-setup.exe   ← 推荐这个，双击安装
└─ msi\my-idea_1.2.0_x64_en-US.msi
```
裸 exe 在 `src-tauri\target\release\my-idea.exe`（但它依赖同目录的随包 Node 与 resources，单独拷走不能用，要分发就发安装包）。

## 第 4 步：安装与验收
1. 双击 `*-setup.exe` 安装。未做代码签名，SmartScreen 可能拦截：点「更多信息 → 仍要运行」。
2. 从开始菜单/桌面打开 my-idea，验收四样：
   - [ ] 窗口正常打开，图标是紫蓝渐变代码括号
   - [ ] 顶栏填一个真实仓库路径，能连接、看到改动列表
   - [ ] 勾选文件能提交；制造一次冲突能用三栏窗解决
   - [ ] `.vue` 文件里 Ctrl+点击组件/方法能跳转（首次连接语言服务器加载几秒）
3. 关掉应用后，任务管理器里不应残留 my-idea 的 node 进程。

## 手动打包（不用脚本时）
```powershell
npm install
powershell -ExecutionPolicy Bypass -File .\scripts\fetch-node-sidecar.ps1
npm run tauri build                      # exe + msi 都打
npm run tauri build -- --bundles nsis    # 只打 exe 安装包
npm run tauri build -- --bundles msi     # 只打 msi
npm run tauri build -- --no-bundle       # 只编译裸 exe
npm run tauri dev                        # 开发模式弹桌面窗口调试
npx tauri info                           # 环境自检
```

## 常见报错速查
| 报错 | 原因 | 解法 |
|---|---|---|
| `linker 'link.exe' not found` | 没装 MSVC C++ 生成工具，或 Rust 是 GNU 版 | 装 Build Tools 勾「使用 C++ 的桌面开发」；`rustup default stable-msvc` 后重开终端 |
| `failed to run light.exe` | 打 MSI 缺 VBSCRIPT | 设置→应用→可选功能→启用 VBSCRIPT；或先只打 exe：`--bundles nsis` |
| externalBin 找不到 | 随包 Node 没下载 | 重跑 `scripts\fetch-node-sidecar.ps1`，查网络/代理 |
| 图标报错 | icons 缺失 | 确认 `src-tauri\icons\icon.ico` 存在；换 logo 后用 `npx tauri icon assets\logo.png` 重新生成 |
| 窗口白屏 | 前端构建失败 | 先单独 `npm run build` 看 dist 是否生成、报错在哪 |
| 应用开了但 git 连不上 | 随包服务没起来/1421 端口被占 | 先关掉之前手动跑的 dev:all/sidecar；看应用报错提示；任务管理器结束残留 node 后重开 |
| SmartScreen 拦截安装 | 未代码签名 | 自己用点「更多信息→仍要运行」；要公开发布再买签名证书 |
| npm install 失败 | 网络/代理 | 换 npm 源或开代理后重跑脚本（可重复跑，已完成的步骤会跳过/复用） |

## 改版本号再打包
三处一起改，保持一致：`package.json`、`src-tauri\tauri.conf.json`、`src-tauri\Cargo.toml` 的 version，然后重跑 `.\build-installer.ps1`。

## 干净重打
构建状态怪了就删缓存重来（不删源码）：
```powershell
Remove-Item -Recurse -Force src-tauri\target, dist
.\build-installer.ps1
```

## 说明
- 安装包体积会比纯 Tauri 应用大：里面带了 Node 运行时 + 语言服务器依赖，这是 git/LSP 开箱可用的代价；和 WebStorm 比仍然轻得多。
- 首次 Windows 真编译若有 Rust 报错，把完整报错发回来定位——打包配置已按 Tauri 2 规范备好，但这一步只能在你的 Windows 上最终验证。
