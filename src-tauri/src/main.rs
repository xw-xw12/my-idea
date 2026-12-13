// my-idea 桌面壳：窗口 + 随包 Node sidecar 的生命周期管理。
// 打包后布局（tauri.conf.json 的 externalBin + resources 决定）：
//   <安装目录>/my-idea.exe
//   <安装目录>/my-idea-node.exe          ← externalBin，官方 Node 运行时
//   <资源目录>/server/git-server.mjs     ← resources 映射
//   <资源目录>/node_modules/...          ← 语言服务器依赖（整包，见 README 体积说明）
// 应用启动时拉起 node server/git-server.mjs（127.0.0.1:1421），退出时杀掉整个进程树
// （含 LSP 三进程）。前端不改，仍走 http://127.0.0.1:1421。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::OpenOptions;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{Manager, RunEvent, WindowEvent};

const SIDECAR_PORT: u16 = 1421;

struct SidecarState(Mutex<Option<Child>>);

#[tauri::command]
fn ping() -> &'static str {
    "my-idea tauri shell ok"
}

/// Windows 原生弹窗：服务起不来时给可见错误，不静默失败。
#[cfg(windows)]
fn show_error(title: &str, message: &str) {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(
            hwnd: *mut std::ffi::c_void,
            text: *const u16,
            caption: *const u16,
            utype: u32,
        ) -> i32;
    }
    let to_wide = |s: &str| {
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect::<Vec<u16>>()
    };
    let text = to_wide(message);
    let caption = to_wide(title);
    unsafe {
        // MB_ICONERROR | MB_TOPMOST
        MessageBoxW(
            std::ptr::null_mut(),
            text.as_ptr(),
            caption.as_ptr(),
            0x0000_0010 | 0x0004_0000,
        );
    }
}

#[cfg(not(windows))]
fn show_error(title: &str, message: &str) {
    eprintln!("[{title}] {message}");
}

/// 打 /api/health，确认 1421 上跑的是不是自家 sidecar。
fn health_ok() -> bool {
    let addr = format!("127.0.0.1:{SIDECAR_PORT}");
    let Ok(mut stream) = TcpStream::connect(&addr) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(800)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(800)));
    let req = "GET /api/health HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n";
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = String::new();
    let _ = stream.read_to_string(&mut buf);
    buf.contains("my-idea-git-sidecar")
}

fn port_busy() -> bool {
    TcpStream::connect(format!("127.0.0.1:{SIDECAR_PORT}")).is_ok()
}

fn first_existing(candidates: Vec<PathBuf>) -> Option<PathBuf> {
    candidates.into_iter().find(|p| p.exists())
}

/// 找 server/git-server.mjs：打包布局优先，开发布局兜底（tauri dev 时资源未必已复制）。
fn find_server_script(app: &tauri::AppHandle) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(res) = app.path().resource_dir() {
        candidates.push(res.join("server").join("git-server.mjs"));
        candidates.push(res.join("resources").join("server").join("git-server.mjs"));
        candidates.push(res.join("..").join("server").join("git-server.mjs"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("server").join("git-server.mjs"));
            candidates.push(
                dir.join("..")
                    .join("..")
                    .join("..")
                    .join("server")
                    .join("git-server.mjs"),
            );
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("server").join("git-server.mjs"));
        candidates.push(cwd.join("..").join("server").join("git-server.mjs"));
    }
    // 不 canonicalize：Windows 上会得到 \\?\ 前缀路径，Node/LSP 的 file:// 映射容易出岔子
    first_existing(candidates)
}

/// 找随包 Node 运行时：externalBin 打包后与主 exe 同目录、去掉 target triple 后缀。
/// 开发机没跑 fetch 脚本时回退系统 node（仅 dev 便利，打包构建脚本会强制先下载）。
fn find_node_exe(app: &tauri::AppHandle) -> PathBuf {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("my-idea-node.exe"));
            candidates.push(dir.join("my-idea-node"));
            candidates.push(
                dir.join("..")
                    .join("..")
                    .join("binaries")
                    .join("my-idea-node-x86_64-pc-windows-msvc.exe"),
            );
        }
    }
    if let Ok(res) = app.path().resource_dir() {
        candidates.push(res.join("my-idea-node.exe"));
        candidates.push(
            res.join("binaries")
                .join("my-idea-node-x86_64-pc-windows-msvc.exe"),
        );
        candidates.push(
            res.join("..")
                .join("src-tauri")
                .join("binaries")
                .join("my-idea-node-x86_64-pc-windows-msvc.exe"),
        );
    }
    first_existing(candidates).unwrap_or_else(|| PathBuf::from("node"))
}

fn sidecar_log(app: &tauri::AppHandle) -> Option<std::fs::File> {
    let dir = app.path().app_log_dir().ok()?;
    std::fs::create_dir_all(&dir).ok()?;
    OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("sidecar.log"))
        .ok()
}

fn start_sidecar(app: &tauri::AppHandle) -> Result<Option<Child>, String> {
    // 已有自家服务在跑（开发时手动 npm run sidecar）：复用，退出时不杀它。
    if health_ok() {
        return Ok(None);
    }
    if port_busy() {
        return Err(format!(
            "端口 {SIDECAR_PORT} 已被其他程序占用，my-idea 的本地服务起不来。\n\
             请关闭占用该端口的程序后重新打开 my-idea。\n\
             （可在 PowerShell 用 netstat -ano | findstr :{SIDECAR_PORT} 查看占用进程）"
        ));
    }
    let script = find_server_script(app).ok_or_else(|| {
        "找不到随包服务文件 server/git-server.mjs，安装可能不完整，请重新安装 my-idea。".to_string()
    })?;
    let node = find_node_exe(app);
    let mut cmd = Command::new(&node);
    cmd.arg(&script)
        .env("MY_IDEA_GIT_PORT", SIDECAR_PORT.to_string())
        // 父进程看门狗：应用崩溃/被强杀时 sidecar 自行退出，避免孤儿进程占端口
        .env("MY_IDEA_PARENT_PID", std::process::id().to_string())
        .stdin(Stdio::null());
    if let Some(log) = sidecar_log(app) {
        if let Ok(log2) = log.try_clone() {
            cmd.stdout(Stdio::from(log)).stderr(Stdio::from(log2));
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd.spawn().map_err(|e| {
        format!(
            "启动随包 Node 服务失败：{e}\nnode 路径：{}\n服务脚本：{}",
            node.display(),
            script.display()
        )
    })?;
    // 等健康检查通过再放行（最多约 8 秒）
    for _ in 0..80 {
        if health_ok() {
            return Ok(Some(child));
        }
        if let Ok(Some(status)) = child.try_wait() {
            return Err(format!(
                "本地服务启动后立即退出（{status}），日志见应用日志目录 sidecar.log。"
            ));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    show_error(
        "my-idea",
        "本地服务启动较慢，git/LSP 功能可能稍等片刻才可用。若长时间连不上，请重启应用。",
    );
    Ok(Some(child))
}

/// 杀掉 sidecar 及其子进程树（LSP 三进程是它的子进程）。
fn kill_sidecar(child: &mut Child) {
    let pid = child.id();
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(not(windows))]
    {
        let _ = Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .status();
        std::thread::sleep(Duration::from_millis(300));
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn stop_sidecar(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<SidecarState>() {
        if let Ok(mut guard) = state.0.lock() {
            if let Some(mut child) = guard.take() {
                kill_sidecar(&mut child);
            }
        }
    }
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(SidecarState(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![ping])
        .setup(|app| {
            // sidecar 后台线程启动：窗口先显示欢迎页，不等健康检查（冷启动卡十秒的主因之一：
            // setup 同步等 node 拉起+health，窗口一直不出现）。前端连不上时会自行重试/报错。
            let handle = app.handle().clone();
            std::thread::spawn(move || match start_sidecar(&handle) {
                Ok(child) => {
                    if let Some(state) = handle.try_state::<SidecarState>() {
                        if let Ok(mut guard) = state.0.lock() {
                            *guard = child;
                        }
                    }
                }
                Err(e) => {
                    show_error("my-idea 本地服务启动失败", &e);
                    if let Some(window) = handle.get_webview_window("main") {
                        let _ = window.set_title("my-idea（本地服务未启动，git/LSP 不可用）");
                    }
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::Destroyed = event {
                stop_sidecar(window.app_handle());
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building my-idea")
        .run(|app_handle, event| {
            if let RunEvent::Exit = event {
                stop_sidecar(app_handle);
            }
        });
}
