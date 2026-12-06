// release 走 Windows GUI 子系统：不弹控制台黑框（debug 保留控制台方便看 panic）
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

// 梦神破甲 · autokill-purge 桌面壳（Tauri 2）
//
// 职责很薄：把一个**零依赖 Node 服务**拉起来，然后让 WebView 指向它。
//   · 资源布局：安装目录下 resources/app/{web,plugin,scripts,assets,package.json,node.exe}
//   · 端口：每次启动现取一个空闲端口，通过 PURGE_WEB_PORT 传给 server.mjs，避免和已开的控制台打架
//   · 启动顺序：先上屏内置 splash（desktop/ui），**等 HTTP 真的能应答**再切到控制台。
//     只等 TCP 是不够的：server.mjs listen 之后马上跑启动预热/自检，事件循环会被占住几十秒，
//     这时候窗口已经开出来、文档请求却排着队 -> WebView 只拿到 about:blank，也就是白屏。
//   · 退出：窗口关闭 → 杀掉 node 子进程，不留孤儿
//   · Node：优先用随包 node.exe；没有就回落到 PATH 里的 node（≥22）
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

struct ChildProc(Mutex<Option<Child>>);

/// 窗口已经切到控制台后，后台线程不再改页面。
static NAVIGATED: AtomicBool = AtomicBool::new(false);

fn chrono_like() -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    format!("{}.{:03}", now.as_secs(), now.subsec_millis())
}

/// 桌面壳没有控制台，排查只能靠文件日志。
/// 原来硬编码 C:\Users\Administrator，普通用户下写不进去、静默丢日志；改成随用户的数据目录。
fn diag_path() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    base.join("com.eternal.autokillpurge").join("desktop-diag.log")
}

fn diag(msg: &str) {
    let path = diag_path();
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(f, "[{}] {}", chrono_like(), msg);
    }
}

/// Windows 的 resource_dir() 会带 \\?\ 扩展前缀；node 解析脚本路径时不吃这个前缀。
fn plain(p: PathBuf) -> PathBuf {
    let s = p.to_string_lossy().to_string();
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        return PathBuf::from(rest.to_string());
    }
    p
}

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .and_then(|l| l.local_addr())
        .map(|a| a.port())
        .unwrap_or(8792)
}

fn port_open(port: u16) -> bool {
    TcpStream::connect_timeout(
        &format!("127.0.0.1:{}", port).parse().unwrap(),
        Duration::from_millis(300),
    )
    .is_ok()
}

fn wait_port(port: u16, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if port_open(port) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    false
}

/// 真的问一次 HTTP：GET /api/ping（签署前也放行），必须拿到 200。
/// 注意此时服务可能已经 listen 但事件循环正忙，所以每轮都要短超时 + 重试。
fn http_ready(port: u16) -> bool {
    let addr = match format!("127.0.0.1:{}", port).parse() {
        Ok(a) => a,
        Err(_) => return false,
    };
    let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_millis(600)) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(2500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(1500)));
    let req = format!(
        "GET /api/ping HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAccept: */*\r\nConnection: close\r\n\r\n",
        port
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 512];
    match stream.read(&mut buf) {
        Ok(n) if n > 0 => {
            let head = String::from_utf8_lossy(&buf[..n]).to_string();
            head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200")
        }
        _ => false,
    }
}

#[allow(dead_code)]
fn wait_http(port: u16, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if http_ready(port) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(400));
    }
    false
}

/// 安装后资源在 <resource_dir>/app；开发态回落到仓库根（src-tauri/../..）。
fn app_root(app: &tauri::App) -> PathBuf {
    if let Ok(dir) = app.path().resource_dir() {
        let bundled = dir.join("app");
        if bundled.join("web").join("server.mjs").exists() {
            return bundled;
        }
    }
    let cwd = std::env::current_dir().unwrap_or_default();
    for cand in [
        cwd.clone(),
        cwd.join(".."),
        cwd.join("..").join(".."),
        cwd.join("..").join("..").join(".."),
    ] {
        if cand.join("web").join("server.mjs").exists() {
            return cand;
        }
    }
    cwd
}

fn node_bin(root: &Path) -> PathBuf {
    if let Ok(forced) = std::env::var("PURGE_NODE") {
        let p = PathBuf::from(forced);
        if p.exists() {
            return p;
        }
    }
    let bundled = root.join("node.exe");
    if bundled.exists() {
        return bundled;
    }
    PathBuf::from("node")
}

fn spawn_server(root: &Path, port: u16) -> Option<Child> {
    let node = node_bin(root);
    let entry = root.join("web").join("server.mjs");
    let mut cmd = Command::new(&node);
    cmd.arg(&entry)
        .current_dir(root)
        .env("PURGE_WEB_PORT", port.to_string())
        .env("PURGE_ROOT", root.to_string_lossy().to_string())
        .stdin(Stdio::null());
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    // node 的 stdout/stderr 落文件（app\data\logs\node-<pid>.log）：桌面壳崩了也能查
    let log_dir = root.join("data").join("logs");
    let _ = std::fs::create_dir_all(&log_dir);
    let log_path = log_dir.join(format!("node-{}.log", std::process::id()));
    match std::fs::OpenOptions::new().create(true).append(true).open(&log_path) {
        Ok(f) => {
            match f.try_clone() {
                Ok(f2) => { cmd.stdout(Stdio::from(f)); cmd.stderr(Stdio::from(f2)); }
                Err(_) => { cmd.stdout(Stdio::from(f)); }
            }
        }
        Err(_) => { cmd.stdout(Stdio::null()); cmd.stderr(Stdio::null()); }
    }
    cmd.spawn().ok()
}

/// 内联 splash：不依赖内置资源。
/// 实测 Tauri 2.12.7 在这台机器上**不会执行**建窗时给的首个 URL（App 与 External 都一样），
/// 内置 desktop/ui/index.html 永远不会被加载 → 纯白。这里用 eval 直接把深色提示画进空白文档。
const SPLASH_JS: &str = r#"(() => {
  const css = 'html,body{margin:0;height:100%;background:#0b0b0c;color:#c9c9cf;font:14px/1.6 "Segoe UI",system-ui,sans-serif}'
    + '.wrap{height:100%;display:grid;place-items:center;text-align:center;gap:10px}'
    + '.t{font-size:18px;font-weight:600;color:#f2f2f5;letter-spacing:.02em}'
    + '.s{opacity:.62}'
    + '.bar{width:220px;height:3px;margin-top:14px;border-radius:2px;background:#1c1c20;overflow:hidden}'
    + '.bar i{display:block;height:100%;width:40%;background:linear-gradient(90deg,#ff8a3d,#ffd166);animation:slide 1.1s ease-in-out infinite}'
    + '@keyframes slide{0%{transform:translateX(-100%)}100%{transform:translateX(350%)}}';
  const st = document.createElement('style');
  st.textContent = css;
  document.head.appendChild(st);
  document.title = '梦神破甲 · autokill-purge';
  document.body.innerHTML = '<div class="wrap"><div class="t">梦神破甲 · autokill-purge</div>'
    + '<div class="s">正在拉起本地控制台（127.0.0.1）…</div><div class="bar"><i></i></div></div>';
})()"#;

/// 把 splash 上的文案改掉（拉起失败时给可执行的排查信息，而不是一直转圈）。
fn splash_error(win: &WebviewWindow, port: u16, log: &Path) {
    let msg = format!(
        "本地控制台没能起来（127.0.0.1:{}）。\n可以查看日志：{}\n或重开本程序；端口被占用时会自动换端口。",
        port,
        log.display()
    );
    let quoted = serde_json::to_string(&msg).unwrap_or_else(|_| "\"启动失败\"".into());
    let script = format!(
        "(() => {{ const s = document.querySelector('.s'); if (s) s.textContent = {q}; const t = document.querySelector('.t'); if (t) t.textContent = '控制台启动失败'; const b = document.querySelector('.bar'); if (b) b.style.display = 'none'; }})()",
        q = quoted
    );
    if win.eval(&script).is_err() {
        diag("splash_error eval failed");
    }
}

/// WebView2 刚建好时 eval 可能被丢掉（脚本还没挂上），所以前几百毫秒重试几次。
fn eval_retry(win: &WebviewWindow, script: &str, times: usize) {
    for i in 0..times {
        if let Err(e) = win.eval(script) {
            diag(&format!("eval failed ({}/{}): {}", i + 1, times, e));
        }
        if i + 1 < times {
            std::thread::sleep(Duration::from_millis(320));
        }
    }
}

/// 显示内置 splash。这台机器上 `eval` 对未加载文档不生效，只有 `navigate` 可靠，
/// 所以 splash 也走导航（内置资源已随 exe 打包，离线可用）。
fn show_splash(win: &WebviewWindow) {
    match "http://tauri.localhost/index.html".parse::<tauri::Url>() {
        Ok(u) => {
            if let Err(e) = win.navigate(u) {
                diag(&format!("splash navigate failed: {}", e));
            }
        }
        Err(e) => diag(&format!("splash url parse failed: {}", e)),
    }
}

/// 预热一个 GET（只等第一块响应，不读 body）。
/// 首屏 /api/readiness 冷启动首次调用要 20s+（懒加载），趁 splash 还在先跑掉，进控制台就不用等。
fn http_warm(port: u16, path: &str, timeout: Duration) -> Option<Duration> {
    let addr = format!("127.0.0.1:{}", port).parse().ok()?;
    let start = Instant::now();
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(800)).ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(2000)));
    let req = format!(
        "GET {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAccept: */*\r\nConnection: close\r\n\r\n",
        path, port
    );
    stream.write_all(req.as_bytes()).ok()?;
    let deadline = Instant::now() + timeout;
    let mut buf = [0u8; 256];
    loop {
        if Instant::now() >= deadline {
            return None;
        }
        match stream.read(&mut buf) {
            Ok(0) => return None,
            Ok(_) => return Some(start.elapsed()),
            Err(ref e)
                if e.kind() == std::io::ErrorKind::WouldBlock
                    || e.kind() == std::io::ErrorKind::TimedOut =>
            {
                continue
            }
            Err(_) => return None,
        }
    }
}

/// 后台等 HTTP 就绪 → 切到控制台。等不到就把 splash 改成报错页。
fn watch_and_navigate(win: WebviewWindow, port: u16, log: PathBuf) {
    // 先把 splash 投上去（WebView2 初始化期间的导航可能被吞，重试几次）
    for _ in 0..3 {
        show_splash(&win);
        std::thread::sleep(Duration::from_millis(350));
    }
    // TCP 只用来快速失败：node 根本没起来就别等 4 分钟
    let tcp_up = wait_port(port, Duration::from_secs(30));
    diag(&format!("port up={}", tcp_up));

    let deadline = Instant::now() + Duration::from_secs(240);
    let mut ok = tcp_up && http_ready(port);
    while !ok && tcp_up && Instant::now() < deadline {
        // 还在等：保持 splash（重投一次，顺带保证画面不被清掉）
        show_splash(&win);
        if http_ready(port) {
            ok = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(1500));
    }
    diag(&format!("http ready={} port={}", ok, port));
    if !ok {
        splash_error(&win, port, &log);
        return;
    }
    // splash 期间把首屏接口预热掉：控制台一打开就是热的
    match http_warm(port, "/api/readiness", Duration::from_secs(60)) {
        Some(d) => diag(&format!("readiness warm ok={}ms", d.as_millis())),
        None => diag("readiness warm timeout/skip"),
    }
    let target = format!("http://127.0.0.1:{}/", port);
    let mut parsed = match target.parse::<tauri::Url>() {
        Ok(u) => u,
        Err(e) => {
            diag(&format!("url parse failed: {}", e));
            splash_error(&win, port, &log);
            return;
        }
    };
    for attempt in 1..=3u32 {
        match win.navigate(parsed.clone()) {
            Ok(()) => {
                NAVIGATED.store(true, Ordering::Relaxed);
                diag(&format!("navigate ok attempt={}", attempt));
                return;
            }
            Err(e) => {
                diag(&format!("navigate failed attempt={} err={}", attempt, e));
                std::thread::sleep(Duration::from_millis(600 * u64::from(attempt)));
                if let Ok(u) = target.parse::<tauri::Url>() {
                    parsed = u;
                }
            }
        }
    }
    splash_error(&win, port, &log);
}

pub fn run() {
    diag("run() entered");
    tauri::Builder::default()
        .setup(|app| {
            let root = plain(app_root(app));
            let port = free_port();
            diag(&format!(
                "root={:?} node={:?} port={} log={:?}",
                root,
                node_bin(&root),
                port,
                diag_path()
            ));
            let child = spawn_server(&root, port);
            diag(&format!("spawn ok={}", child.is_some()));
            app.manage(ChildProc(Mutex::new(child)));

            // 先让 splash 上屏：窗口立即可见，不再是一块白板。
            // 用 about:blank 建窗：runtime-wry 对 "about:blank" 会**跳过**首次导航，
            // 这样窗口里没有别的导航来抢文档，下面 eval 的 splash 才留得住。
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External("about:blank".parse()?))
                .title("梦神破甲 · autokill-purge")
                .inner_size(1440.0, 940.0)
                .min_inner_size(1024.0, 640.0)
                .build()?;

            // splash 交给后台线程画（WebView2 刚建好时 eval 会被丢，需要重试）。

            // 所有等待都放进后台线程：setup 里一阻塞，窗口就是白板（之前等 TCP 的那 30s 就是白的）
            let win = window.clone();
            let log = diag_path();
            std::thread::spawn(move || watch_and_navigate(win, port, log));
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build tauri app")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                if let Some(state) = app.try_state::<ChildProc>() {
                    if let Ok(mut guard) = state.0.lock() {
                        if let Some(mut child) = guard.take() {
                            let _ = child.kill();
                        }
                    }
                }
            }
        });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
fn main() {
    run()
}
