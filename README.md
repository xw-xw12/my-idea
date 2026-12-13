# my-idea（v1.8）

Johnson 自研的轻量前端 IDE：WebStorm 的 Git 手感、AI 产出验收台定位（默认只预览，Ctrl+E 解锁编辑）。蓝图见 `../my-idea-blueprint.md`。

当前进度：v1.8 Changelist 目录层级树（目录勾选全选/半选、单链压缩）、分支 popover 锚定胶囊弹出（非居中）、修复 Windows 正斜杠仓库路径读文件被误杀（点文件不显示）；v1.7 两行顶栏（菜单栏 文件/Git popover + 工具栏，窗口按钮与菜单栏同行）、「打开项目」单入口（桌面原生选择器/浏览器居中弹窗填路径）、未打开项目欢迎页卡片（最近项目可点选/移除）；v1.6 浮岛圆角布局（面板圆角卡片+间隙）、顶栏补齐（项目下拉/分支胶囊/更新/提交/推送/回滚/后退前进）、运行配置（下拉记忆+参数/工作目录编辑+运行/停止）；**v0 壳 + v0.2 提交窗 + v0.3 部分提交/分支弹窗 + v0.4 三方合并 + v0.5 Log 图谱 + v0.6 语言智能 + v1 日常主力 + v1.1 真 LSP（跨文件与 .vue 点击跳转）**，全部接真实 git / 真实语言服务器。v1.5 桌面版原生文件夹选择器（不再弹 WebView2 权限窗）、居中自绘弹窗、活动栏/面包屑/标签相对路径、深浅双主题、文件树「始终选择打开的文件」开关；v1.4 文件树根节点+展开/收起工具条、自定义标题栏（窗口按钮与工具栏同行）、欢迎页；v1.3 UI 打磨（可拖拽布局+尺寸记忆、细滚动条、顶栏重排、文件类型图标、统一深色色板）；v1.2 补齐 Windows 安装包打包：Tauri 壳启动时自动拉起随包 Node 服务，git/LSP 全通（首次 Windows 构建需在本机跑，见「打 Windows 安装包」）。

## 架构（为什么有个 Node sidecar）

浏览器前端跑不了 git CLI。git/工具层是本地 Node 服务；打包成桌面应用后，Tauri 壳启动时自动拉起随包的 Node 运行时执行它，退出时杀掉整个进程树，用户无感。开发时则由 dev:all 拉起同一个服务。 `server/git-server.mjs`（零依赖，只监听 `127.0.0.1:1421`，所有命令参数数组执行、不拼 shell；npm scripts 只允许跑 `package.json` 里已定义的 script 名）。前端只认 `src/platform/git.ts` 的函数签名，套 Tauri 时逐个换成 Rust command，界面不用改：

| sidecar API | 未来 Tauri command |
|---|---|
| `POST /api/repo`、`GET /api/status`、文件树/读写 | `git_open_repo` / `git_status` / `read_tree` / `read_file` / `write_file` |
| `GET /api/diff`、`POST /api/commit`、`/api/outgoing`、`/api/push` | `git_diff` / `git_commit` / `git_outgoing` / `git_push` |
| 分支/checkout/merge、冲突/三方合并一组 | `git_branches` / `git_checkout` / `git_merge` / `git_conflicts` / `git_resolve` … |
| `GET /api/log`、`/api/log/files`、`/api/log/diff` | `git_log` / `git_commit_files` / `git_commit_diff` |
| `POST /api/cherry-pick`、`/api/revert`、`/api/reset`、`/api/tag`、`/api/update` | `git_cherry_pick` / `git_revert` / `git_reset` / `git_tag` / `git_update` |
| `POST /api/diagnose`、`/api/format`、`/api/search`、`/api/replace` | `diagnose` / `format_file` / `search` / `replace` |
| `GET /api/scripts`、`/api/scripts/run|output|stop`、`/api/preview/probe` | `list_scripts` / `run_script` / `script_output` / `stop_script` / `probe_ports` |
| `GET /api/watch`（SSE 文件监听） | Tauri event + `notify` crate |
| `POST /api/lsp/*`（definition/references/hover/completion/rename） | `lsp_*` commands，Rust 侧照 `server/lsp.mjs` 拉起同样的语言服务器 |

提交实现：临时索引（`GIT_INDEX_FILE`）只装勾选文件/hunk，再 `git commit`（会跑 pre-commit hooks），全程不碰真实暂存区；提交后把已提交路径的索引同步到新 HEAD，未勾选改动原样留在工作区。

## 真 LSP（v1.1）：点击跳转方法/变量

打开项目后 sidecar 按仓库根目录自动拉起三个进程（状态栏 `LSP ●` 表示运行中，`○`/红色表示未运行/失败并已回退 Monaco 内置服务）：

1. **typescript-language-server + @vue/typescript-plugin**：definition / references / hover / rename / script 补全的主力。Vue 插件把 SFC 映射成 TS，所以 `.vue` 模板里的组件名、变量、事件方法也能跳；`tsconfig` 的 `paths` 别名（如 `@/*`）按项目配置解析。
2. **@vue/language-server 3.x**：模板补全（组件名/props）主力，其余查询作 fallback。3.x 是 always-on hybrid，不自带 TS 服务。
3. **raw tsserver + @vue/typescript-plugin（桥）**：回答 Vue server 的 `tsserver/request` 通知，这是 3.x 的必需接法。

三者都是本项目 `dependencies`（typescript 5.9 + typescript-language-server 6 + @vue/language-server 3.4），`npm install` 后本机可用，不依赖被打开项目装没装。切换仓库自动重启一组；进程意外退出下次请求自动重启一次，仍失败状态栏变红并提示。文档同步：只预览打开也 didOpen，可编辑改动 400ms 防抖 didChange，AI 外部改文件经文件监听同步 didChange。重命名（F2）先预览编辑集（文件数/处数）确认后才由 sidecar 落盘，只改仓库内文件。

支持：Ctrl+点击 / F12 跳定义（跨文件、别名、模板组件/变量/事件）、Shift+F12 查引用、悬停类型、补全（script + 模板合并去重）、F2 跨文件重命名。跳到仓库外类型定义时开只读标签（仅允许仓库与本 IDE 自带 node_modules 范围）。

## 在 Windows 本机跑起来

前置：Node.js 20+（建议 22 LTS）、Git for Windows；全局搜索有 ripgrep 更快，没有自动回退 `git grep`。

```powershell
cd my-idea
npm install
npm run dev:all
```

浏览器打开 http://localhost:1420 。`dev:all` 同时起 sidecar（1421）和 Vite（1420），Ctrl+C 一起停。

用法：点「打开项目」（桌面版原生选择器；浏览器版弹窗填仓库绝对路径，如 `D:\work\my-vue-app`）。文件树、Commit、Log、搜索、诊断、scripts 都走这个项目；路径进最近项目，下次一键切换。顶部菜单栏「文件 / Git」有常用命令 popover。

## 快捷键（对齐 WebStorm 肌肉记忆）

| 快捷键 | 动作 | 说明 |
|---|---|---|
| Ctrl+E | 只预览 / 可编辑切换 | 已拍板默认只预览 |
| Ctrl+K | 聚焦提交信息 | Commit 窗 |
| Ctrl+Shift+K | 推送 | 先弹 outgoing 列表确认；不做 force push |
| Ctrl+T | Update Project | fetch 后选 merge/rebase 上游，冲突进冲突流程；浏览器可能拦截 Ctrl+T 开新标签，拦不住时用分支弹窗的 Merge 代替，Tauri 版无此问题 |
| Alt+9 | Git Log 面板 | 底部面板切到 Log 并刷新 |
| Ctrl+Shift+F | 全局搜索 | 底部搜索面板并聚焦输入框 |
| Ctrl+S | 保存 | 可编辑模式 |
| Ctrl+点击 / F12 | 跳到定义 | 真 LSP，跨文件与 .vue 模板均可 |
| Shift+F12 | 查找引用 | 真 LSP |
| F2 | 重命名 | 先预览编辑集确认后落盘 |

## 功能与验收清单

### v0.2–v0.4（提交 / 部分提交 / 分支 / 三方合并）
- [ ] 只勾一部分文件提交，未勾选完好保留；changelist 分组；Amend；Commit and Push 先预览 outgoing
- [ ] 同一文件只勾一个 hunk 提交，另一处仍留在改动列表（标「部分」）
- [ ] 分支弹窗搜索/Checkout/Merge/New Branch；重叠改动走 Smart Checkout
- [ ] 冲突三栏窗逐块接受、保存解决、完成 merge；二进制只给 Yours/Theirs

### v0.5 Log 图谱
- [ ] 底部 Git Log 显示分支线图谱（merge 双亲连线）、refs 标签、作者/日期
- [ ] 过滤：分支 / 作者 / 路径 / 关键词，回车生效
- [ ] 点 commit 右侧出文件清单，点文件看该 commit 的 diff（父版 vs 此版）
- [ ] Cherry-Pick / Revert / 新建分支 / 打标签可用；Reset Soft/Mixed 有确认，Hard 二次确认且默认不选

### v0.6 语言智能 + v1.1 真 LSP
- [ ] Problems 面板「运行诊断」：用项目自带 vue-tsc（优先）或 tsc + eslint，诊断点开跳到文件行；项目没装时明确提示、不自动安装
- [ ] 打开项目后状态栏 LSP 变绿；`src/main.ts` 里 Ctrl+点击导入的方法跳到定义文件（`@/` 别名可达）
- [ ] `.vue` 模板里 Ctrl+点击组件名跳到组件文件，点变量/事件方法跳到 script 定义
- [ ] Shift+F12 引用列表跨文件；悬停显示类型；模板与 script 补全都有候选
- [ ] F2 重命名先弹预览（文件/处数），确认后跨文件落盘
- [ ] 顶栏「格式化」：可编辑模式下项目有 Prettier 用 Prettier，没有回退 Monaco 内置；只预览模式拒绝格式化
- [ ] AI/外部改文件：只预览标签自动刷新（保留滚动）、Git 状态与文件树自动刷新；可编辑且有未保存改动时只提示不覆盖

### v1 日常主力
- [ ] 全局搜索（ripgrep 优先/git grep 回退）、正则/大小写、结果分组点开定位
- [ ] 全局替换先预览命中数→确认→执行，替换后在 Commit 面板审 diff
- [ ] 最近项目下拉一键切换仓库
- [ ] Scripts 面板列出 package.json scripts，点击运行、输出流式显示、可停止；只能跑已定义的 script
- [ ] 应用预览：探测 dev server 端口（scripts 里的 --port + 5173/8080/3000/1420）、iframe 预览、桌面/平板/手机宽度切换、新窗口打开

### 自动测试
```powershell
npm test
```
临时目录建真实 git 仓库 + bare 远程，起真实 sidecar 走 HTTP API，**共 68 项断言**：git 流程 52 项（部分文件/hunk 提交、amend、push、Smart Checkout、merge 冲突解决、log 图谱数据与过滤、commit diff、cherry-pick/revert/reset/tag/从 commit 建分支、Update Project、全局搜索/替换、scripts 运行与白名单、文件监听 SSE、诊断解析、Prettier 格式化）+ LSP 16 项（fixture 项目含 tsconfig paths 别名与 .vue 组件：跨文件/模板组件/模板变量/事件跳转、references、hover、模板与 script 补全、didChange 同步、rename 预览/未确认拒绝/确认落盘、停止状态）。

## 配置

`editor.mode` 默认 `"preview"`，浏览器版存 localStorage 模拟 `.my-idea/config.json`；changelist 分组与最近项目按仓库存 localStorage。Tauri 版改存项目文件，结构不变。

## 打 Windows 安装包（v1.2，直接本地运行）

目标产物：双击安装、双击打开就能用的桌面应用，git 提交/合并/LSP 跳转全通，不需要用户装 Node。

原理：Tauri 壳（`src-tauri/src/main.rs`）启动时用随包 Node 运行时（externalBin `my-idea-node.exe`，官方 Node v22.12.0，下载脚本带 SHA256 校验）拉起 `server/git-server.mjs`（resources 随包，监听 127.0.0.1:1421），等健康检查通过再放行；端口被其他程序占用会弹原生错误框说明，不静默失败；窗口关闭/应用退出时 `taskkill /T` 杀掉服务及 LSP 子进程树，壳崩溃时 sidecar 有父进程看门狗自行退出。

一次性环境（构建机，约 20–40 分钟）：
1. Node.js 20+（建议 22 LTS）、Git for Windows。
2. Rust：`winget install --id Rustlang.Rustup` 后 `rustup default stable-msvc`，重开 PowerShell。
3. MSVC C++ 生成工具：Visual Studio Build Tools 勾选「使用 C++ 的桌面开发」。
4. WebView2：Win11 自带；安装包已配 downloadBootstrapper，目标机器缺失时安装器引导下载。

然后一条命令：
```powershell
.\build-installer.ps1
# 若被执行策略拦：powershell -ExecutionPolicy Bypass -File .\build-installer.ps1
```
脚本依次检查环境、npm install、下载并校验随包 Node、tauri build，成功后打印并打开产物目录。安装包在 `src-tauri\target\release\bundle\nsis\*-setup.exe` 与 `...\bundle\msi\*.msi`。未做代码签名，SmartScreen 拦截时点「更多信息→仍要运行」。

体积构成（v1.9.0 起）：resources 只打包 LSP 运行时依赖闭包（typescript/typescript-language-server/@vue 等 82 包，约 54MB；此前整包 node_modules 约 248MB，含 Tauri CLI/Vite/Monaco 等构建期依赖），随包 Node 约 87MB，前端 dist 约 12MB（Monaco 懒加载 chunk，主入口仅约 192KB），Tauri 主程序数 MB。安装后占用预计约 160MB 量级。

如实标注：搭建环境是 Linux 且无 cargo，**Windows 安装包未在此真编译验证**；Rust 壳代码按 Tauri 2 API 编写并做过静态自检（Builder/setup、app.path().resource_dir()/app_log_dir()、get_webview_window、WindowEvent::Destroyed、RunEvent::Exit），首次在本机 build 可能要调的点：externalBin/resources 路径映射细节、capabilities 权限、WiX/VBSCRIPT。构建脚本失败时会停在出错步并给速查提示，把完整报错发回来即可定位。

开发模式仍可 `npm run dev:all` 浏览器跑；`npm run tauri dev` 开桌面窗口（服务由壳自动拉起，或复用已手动启动的 sidecar）。

## 已知限制

- Windows 安装包未在搭建环境真编译（Linux 无 cargo），首次本机 build 见上节标注；sidecar 只监听本机 127.0.0.1，不要把 1421 暴露到局域网。npm scripts 面板仍需本机有 npm（随包只有 Node 运行时），没装 Node 的机器上该面板不可用，其余功能不受影响。
- LSP 首次连接后项目加载需要几秒，刚打开就点跳转可能先落到 import 行，稍等再点即达定义；大项目三进程内存占用明显（各约 150–350MB），这是真语言服务器的代价。
- `.vue` 高亮是近似 HTML 的 Monarch（语义靠 LSP）；模板 props 补全依赖 Vue server，个别场景候选可能不全。诊断仍靠 vue-tsc 面板全量运行，LSP 不推增量诊断。
- Windows 注意：仓库路径填绝对路径（如 `D:\work\my-vue-app`），盘符/反斜杠 sidecar 与前端都做了归一；Ctrl+C 停 dev:all 时若有语言服务器进程残留，在任务管理器结束 node 进程即可（stdin 断开后它们通常自行退出）。
- 诊断只跑项目已装的工具且全量运行（大项目 vue-tsc 可能要几十秒）；不做增量诊断。
- 部分提交按 hunk 粒度（上下文 3 行），行级未做；二进制只能整文件提交/接受一侧。
- push/Update 需要本机 git 凭证已配好（`GIT_TERMINAL_PROMPT=0`，不弹凭证窗）；force push 故意不做，reset --hard 必须二次确认。
- scripts 输出用轮询（600ms）而非真终端，无 PTY，交互式命令（需要输入的）跑不了；停止进程在 Windows 上可能杀不干净子进程树。
- 应用预览 iframe 受目标站点 X-Frame-Options 限制时可能空白，用「新窗口打开」。
- Monaco 全量语言包构建 chunk 较大（gzip 约 900K），后续按需裁剪。
