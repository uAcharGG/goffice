#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, Url, WindowEvent};
use tiny_http::{Header, Response, Server};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

struct CoreChildGuard(Arc<Mutex<Option<Child>>>);

impl CoreChildGuard {
    fn kill(&self) {
        if let Ok(mut slot) = self.0.lock() {
            if let Some(mut child) = slot.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

struct LaunchState {
    started_at: Instant,
    core_url: Mutex<Option<String>>,
    core_endpoint: Mutex<Option<(u16, String)>>,
    allow_close: Arc<AtomicBool>,
}

fn post_core_json(port: u16, token: &str, path: &str, payload: &Value) -> bool {
    use std::io::Write;
    let body = serde_json::to_vec(payload).unwrap_or_else(|_| b"{}".to_vec());
    if let Ok(mut stream) = std::net::TcpStream::connect(("127.0.0.1", port)) {
        let req = format!(
            "POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nX-Goffice-Token: {token}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        return stream.write_all(req.as_bytes()).is_ok() && stream.write_all(&body).is_ok();
    }
    false
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeInfo {
    kind: &'static str,
    app_name: &'static str,
    app_id: &'static str,
    version: &'static str,
    platform: &'static str,
    arch: &'static str,
    boot_ms: u128,
    exe_size_mb: f64,
    core_url: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileFilterInput {
    name: Option<String>,
    extensions: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DialogOpenOptions {
    title: Option<String>,
    default_path: Option<String>,
    properties: Option<Vec<String>>,
    filters: Option<Vec<FileFilterInput>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DialogSaveOptions {
    title: Option<String>,
    default_path: Option<String>,
    filters: Option<Vec<FileFilterInput>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DialogMessageOptions {
    #[serde(rename = "type")]
    kind: Option<String>,
    title: Option<String>,
    message: Option<String>,
    detail: Option<String>,
    buttons: Option<Vec<String>>,
    #[allow(dead_code)]
    default_id: Option<usize>,
    cancel_id: Option<usize>,
}

fn find_repo_root() -> PathBuf {
    let mut cur = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| PathBuf::from("."));
    for _ in 0..8 {
        if cur.join("apps").join("shell-tauri").join("core").join("core-host.mjs").exists() {
            return cur;
        }
        if let Some(parent) = cur.parent() {
            cur = parent.to_path_buf();
        } else {
            break;
        }
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn generate_token() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("gn-{}-{:x}", std::process::id(), nanos)
}

fn json_response(status: u16, value: Value) -> Response<std::io::Cursor<Vec<u8>>> {
    let body = serde_json::to_vec(&value).unwrap_or_else(|_| b"{}".to_vec());
    let mut resp = Response::from_data(body).with_status_code(status);
    if let Ok(h) = Header::from_bytes("Content-Type", "application/json; charset=utf-8") {
        resp = resp.with_header(h);
    }
    resp
}

fn start_native_callback_server(app: AppHandle) -> Result<(String, String), String> {
    let server = Server::http("127.0.0.1:0").map_err(|e| e.to_string())?;
    let port = server
        .server_addr()
        .to_ip()
        .map(|a| a.port())
        .ok_or("failed to bind native callback server")?;
    let token = generate_token();
    let expected_token = token.clone();

    std::thread::spawn(move || {
        for mut req in server.incoming_requests() {
            let auth_ok = req.headers().iter().any(|h| {
                h.field.equiv("X-Goffice-Native-Token") && h.value.as_str() == expected_token
            });
            if !auth_ok {
                let _ = req.respond(json_response(403, json!({ "error": "forbidden" })));
                continue;
            }

            let url = req.url().to_string();
            let mut body_str = String::new();
            let _ = req.as_reader().read_to_string(&mut body_str);
            let payload: Value = serde_json::from_str(&body_str).unwrap_or_else(|_| json!({}));

            let reply = match url.as_str() {
                "/native/dialog_open" => handle_dialog_open(&payload),
                "/native/dialog_save" => handle_dialog_save(&payload),
                "/native/dialog_message" => handle_dialog_message(&payload),
                "/native/shell_trash" => handle_shell_trash(&payload),
                "/native/window_set_title" => {
                    if let (Some(win), Some(t)) = (
                        app.get_webview_window("main"),
                        payload.get("title").and_then(Value::as_str),
                    ) {
                        let _ = win.set_title(t);
                    }
                    json!({ "ok": true })
                }
                "/native/window_minimize" => {
                    if let Some(win) = app.get_webview_window("main") {
                        let _ = win.minimize();
                    }
                    json!({ "ok": true })
                }
                "/native/window_maximize" => {
                    if let Some(win) = app.get_webview_window("main") {
                        let _ = win.maximize();
                    }
                    json!({ "ok": true })
                }
                "/native/window_unmaximize" => {
                    if let Some(win) = app.get_webview_window("main") {
                        let _ = win.unmaximize();
                    }
                    json!({ "ok": true })
                }
                "/native/window_focus" => {
                    if let Some(win) = app.get_webview_window("main") {
                        let _ = win.unminimize();
                        let _ = win.show();
                        let _ = win.set_focus();
                    }
                    json!({ "ok": true })
                }
                "/native/window_close" => {
                    if let Some(state) = app.try_state::<LaunchState>() {
                        state.allow_close.store(true, Ordering::SeqCst);
                    }
                    if let Some(win) = app.get_webview_window("main") {
                        let _ = win.close();
                    }
                    json!({ "ok": true })
                }
                _ => json!({ "ok": false, "error": "unknown action" }),
            };

            let _ = req.respond(json_response(200, reply));
        }
    });

    Ok((format!("http://127.0.0.1:{port}"), token))
}

fn handle_dialog_open(payload: &Value) -> Value {
    let opts: DialogOpenOptions = payload
        .get("options")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or(DialogOpenOptions {
            title: None,
            default_path: None,
            properties: None,
            filters: None,
        });

    let props = opts.properties.unwrap_or_default();
    let is_dir = props.iter().any(|p| p == "openDirectory");
    let is_multi = props.iter().any(|p| p == "multiSelections");

    let mut dlg = rfd::FileDialog::new();
    if let Some(title) = opts.title {
        dlg = dlg.set_title(title);
    }
    if let Some(dp) = opts.default_path {
        let p = PathBuf::from(&dp);
        if p.is_dir() {
            dlg = dlg.set_directory(p);
        } else if let Some(parent) = p.parent() {
            if parent.is_dir() {
                dlg = dlg.set_directory(parent);
            }
        }
    }
    if let Some(filters) = opts.filters {
        for f in filters {
            let exts = f.extensions.unwrap_or_default();
            if exts.is_empty() || exts.iter().any(|e| e == "*") {
                continue;
            }
            let ext_refs: Vec<&str> = exts.iter().map(String::as_str).collect();
            dlg = dlg.add_filter(f.name.unwrap_or_else(|| "Files".to_string()), &ext_refs);
        }
    }

    let paths: Vec<String> = if is_dir {
        if is_multi {
            dlg.pick_folders()
                .unwrap_or_default()
                .into_iter()
                .map(|p| p.to_string_lossy().to_string())
                .collect()
        } else {
            dlg.pick_folder()
                .map(|p| vec![p.to_string_lossy().to_string()])
                .unwrap_or_default()
        }
    } else if is_multi {
        dlg.pick_files()
            .unwrap_or_default()
            .into_iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect()
    } else {
        dlg.pick_file()
            .map(|p| vec![p.to_string_lossy().to_string()])
            .unwrap_or_default()
    };

    json!({
        "canceled": paths.is_empty(),
        "filePaths": paths,
    })
}

fn handle_dialog_save(payload: &Value) -> Value {
    let opts: DialogSaveOptions = payload
        .get("options")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or(DialogSaveOptions {
            title: None,
            default_path: None,
            filters: None,
        });

    let mut dlg = rfd::FileDialog::new();
    if let Some(title) = opts.title {
        dlg = dlg.set_title(title);
    }
    if let Some(dp) = opts.default_path {
        let p = PathBuf::from(&dp);
        if p.is_dir() {
            dlg = dlg.set_directory(p);
        } else {
            if let Some(parent) = p.parent() {
                if parent.is_dir() {
                    dlg = dlg.set_directory(parent);
                }
            }
            if let Some(name) = p.file_name().and_then(|s| s.to_str()) {
                dlg = dlg.set_file_name(name);
            }
        }
    }
    if let Some(filters) = opts.filters {
        for f in filters {
            let exts = f.extensions.unwrap_or_default();
            if exts.is_empty() || exts.iter().any(|e| e == "*") {
                continue;
            }
            let ext_refs: Vec<&str> = exts.iter().map(String::as_str).collect();
            dlg = dlg.add_filter(f.name.unwrap_or_else(|| "Files".to_string()), &ext_refs);
        }
    }

    match dlg.save_file() {
        Some(path) => json!({ "canceled": false, "filePath": path.to_string_lossy().to_string() }),
        None => json!({ "canceled": true, "filePath": Value::Null }),
    }
}

fn handle_dialog_message(payload: &Value) -> Value {
    let opts: DialogMessageOptions = payload
        .get("options")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or(DialogMessageOptions {
            kind: None,
            title: None,
            message: None,
            detail: None,
            buttons: None,
            default_id: None,
            cancel_id: None,
        });

    let title = opts.title.unwrap_or_else(|| "Goffice".to_string());
    let mut desc = opts.message.unwrap_or_default();
    if let Some(detail) = opts.detail {
        if !detail.is_empty() {
            if !desc.is_empty() {
                desc.push_str("\n\n");
            }
            desc.push_str(&detail);
        }
    }

    let level = match opts.kind.as_deref() {
        Some("error") => rfd::MessageLevel::Error,
        Some("warning") => rfd::MessageLevel::Warning,
        _ => rfd::MessageLevel::Info,
    };

    let labels = opts.buttons.unwrap_or_default();
    let count = labels.len();
    let fallback_cancel = opts
        .cancel_id
        .unwrap_or_else(|| count.saturating_sub(1))
        .min(count.saturating_sub(1));

    let buttons = match count {
        0 => rfd::MessageButtons::Ok,
        1 => rfd::MessageButtons::OkCustom(labels[0].clone()),
        2 => rfd::MessageButtons::OkCancelCustom(labels[0].clone(), labels[1].clone()),
        _ => rfd::MessageButtons::YesNoCancelCustom(
            labels[0].clone(),
            labels[1].clone(),
            labels[2].clone(),
        ),
    };

    let res = rfd::MessageDialog::new()
        .set_level(level)
        .set_title(&title)
        .set_description(&desc)
        .set_buttons(buttons)
        .show();

    let response = if count == 0 {
        0
    } else {
        match res {
            rfd::MessageDialogResult::Custom(text) => labels
                .iter()
                .position(|b| b == &text)
                .unwrap_or(fallback_cancel),
            rfd::MessageDialogResult::Ok | rfd::MessageDialogResult::Yes => 0,
            rfd::MessageDialogResult::No => 1.min(count.saturating_sub(1)),
            rfd::MessageDialogResult::Cancel => fallback_cancel,
        }
    };
    json!({ "response": response })
}

#[tauri::command]
fn host_runtime_info(state: tauri::State<'_, LaunchState>) -> RuntimeInfo {
    let exe_size_mb = std::env::current_exe()
        .ok()
        .and_then(|p| std::fs::metadata(p).ok())
        .map(|m| (m.len() as f64 / (1024.0 * 1024.0) * 100.0).round() / 100.0)
        .unwrap_or(0.0);

    RuntimeInfo {
        kind: "tauri-webview2",
        app_name: "Goffice",
        app_id: "com.goffice.app",
        version: env!("CARGO_PKG_VERSION"),
        platform: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        boot_ms: state.started_at.elapsed().as_millis(),
        exe_size_mb,
        core_url: state.core_url.lock().ok().and_then(|g| g.clone()),
    }
}

fn open_core_log_file() -> Option<std::fs::File> {
    let preferred = PathBuf::from(r"D:\Tool\genoffice-toolchain\temp");
    let dir = if preferred.is_dir() {
        preferred
    } else {
        std::env::temp_dir()
    };
    std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(dir.join("goffice-core.log"))
        .ok()
}

fn find_packaged_resources() -> Option<PathBuf> {
    let exe_dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
    let res = exe_dir.join("resources");
    if res.join("core").join("core-host.mjs").exists() {
        Some(res)
    } else {
        None
    }
}

#[cfg(target_os = "windows")]
#[cfg_attr(target_arch = "x86", repr(C, packed(1)))]
#[cfg_attr(not(target_arch = "x86"), repr(C))]
struct SHFILEOPSTRUCTW {
    hwnd: *mut std::ffi::c_void,
    w_func: u32,
    p_from: *const u16,
    p_to: *const u16,
    f_flags: u16,
    f_any_operations_aborted: i32,
    h_name_mappings: *mut std::ffi::c_void,
    lpsz_progress_title: *const u16,
}

#[cfg(target_os = "windows")]
#[link(name = "shell32")]
unsafe extern "system" {
    fn SHChangeNotify(
        w_event_id: i32,
        u_flags: u32,
        dw_item1: *const std::ffi::c_void,
        dw_item2: *const std::ffi::c_void,
    );
    fn SHFileOperationW(lp_file_op: *mut SHFILEOPSTRUCTW) -> i32;
}

#[cfg(target_os = "windows")]
fn handle_shell_trash(payload: &Value) -> Value {
    use std::os::windows::ffi::OsStrExt;
    const FO_DELETE: u32 = 0x0003;
    const FOF_SILENT: u16 = 0x0004;
    const FOF_NOCONFIRMATION: u16 = 0x0010;
    const FOF_ALLOWUNDO: u16 = 0x0040;
    const FOF_NOERRORUI: u16 = 0x0400;

    let Some(raw) = payload.get("path").and_then(Value::as_str) else {
        return json!({ "ok": false, "error": "missing path" });
    };
    let mut normalized = raw.trim().replace('/', "\\");
    if let Some(stripped) = normalized.strip_prefix(r"\\?\") {
        normalized = stripped.to_string();
    }
    // Strip trailing backslashes except for drive roots like "C:\"
    while normalized.ends_with('\\')
        && !(normalized.len() == 3 && normalized.as_bytes()[1] == b':')
    {
        normalized.pop();
    }
    if normalized.is_empty() {
        return json!({ "ok": false, "error": "empty path" });
    }
    if !Path::new(&normalized).exists() {
        return json!({ "ok": true });
    }

    let mut from_wide: Vec<u16> = std::ffi::OsStr::new(&normalized)
        .encode_wide()
        .collect();
    // Double null-terminated list required by SHFileOperationW
    from_wide.push(0);
    from_wide.push(0);

    let mut op = SHFILEOPSTRUCTW {
        hwnd: std::ptr::null_mut(),
        w_func: FO_DELETE,
        p_from: from_wide.as_ptr(),
        p_to: std::ptr::null(),
        f_flags: FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI,
        f_any_operations_aborted: 0,
        h_name_mappings: std::ptr::null_mut(),
        lpsz_progress_title: std::ptr::null(),
    };

    let code = unsafe { SHFileOperationW(&mut op) };
    let aborted = { op.f_any_operations_aborted };
    if code == 0 && aborted == 0 {
        json!({ "ok": true })
    } else {
        json!({ "ok": false, "error": format!("SHFileOperationW failed: code={code}, aborted={aborted}") })
    }
}

#[cfg(not(target_os = "windows"))]
fn handle_shell_trash(_payload: &Value) -> Value {
    json!({ "ok": false, "error": "unsupported platform" })
}

#[cfg(target_os = "windows")]
fn notify_shell_created(path: &Path) {
    use std::os::windows::ffi::OsStrExt;
    const SHCNE_CREATE: i32 = 0x0000_0002;
    const SHCNF_PATHW: u32 = 0x0005;
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    unsafe {
        SHChangeNotify(
            SHCNE_CREATE,
            SHCNF_PATHW,
            wide.as_ptr() as *const std::ffi::c_void,
            std::ptr::null(),
        );
    }
}

#[cfg(not(target_os = "windows"))]
fn notify_shell_created(_path: &Path) {}

fn new_file_base_name(ext: &str) -> Option<&'static str> {
    match ext {
        "docx" => Some("新建 Word 文档"),
        "xlsx" => Some("新建 Excel 表格"),
        "pptx" => Some("新建 PPT 演示"),
        "pdf" => Some("新建 PDF 文档"),
        "md" => Some("新建 Markdown 文档"),
        "html" => Some("新建 HTML 网页"),
        "whiteboard" => Some("新建白板"),
        _ => None,
    }
}

fn find_blank_template(ext: &str) -> Option<PathBuf> {
    let filename = format!("blank.{ext}");
    if let Some(res_dir) = find_packaged_resources() {
        let p = res_dir.join("shell-new").join(&filename);
        if p.exists() {
            return Some(p);
        }
    }
    let dev_p = find_repo_root()
        .join("apps")
        .join("shell")
        .join("build")
        .join("shell-new")
        .join(&filename);
    if dev_p.exists() {
        Some(dev_p)
    } else {
        None
    }
}

fn create_new_document(ext: &str, raw_dir: &str) -> Option<PathBuf> {
    let ext_lower = ext.trim().trim_start_matches('.').to_ascii_lowercase();
    let base = new_file_base_name(&ext_lower)?;
    let cleaned_dir = raw_dir.trim().trim_matches('"');
    let dir = PathBuf::from(cleaned_dir);
    if !dir.is_dir() {
        return None;
    }
    let template = find_blank_template(&ext_lower)?;
    let mut target = dir.join(format!("{base}.{ext_lower}"));
    let mut idx = 2usize;
    while target.exists() {
        target = dir.join(format!("{base} ({idx}).{ext_lower}"));
        idx += 1;
        if idx > 999 {
            return None;
        }
    }
    if std::fs::copy(&template, &target).is_ok() {
        notify_shell_created(&target);
        Some(target)
    } else {
        None
    }
}

fn parse_launch_paths() -> Vec<String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut paths = Vec::new();
    let mut i = 0;
    while i < args.len() {
        if args[i] == "--new-file" && i + 2 < args.len() {
            if let Some(created) = create_new_document(&args[i + 1], &args[i + 2]) {
                paths.push(created.to_string_lossy().to_string());
            }
            i += 3;
            continue;
        }
        let arg = args[i].trim().trim_matches('"');
        if !arg.is_empty() && !arg.starts_with('-') && Path::new(arg).is_file() {
            paths.push(arg.to_string());
        }
        i += 1;
    }
    paths
}

fn instance_lock_path() -> PathBuf {
    if let Ok(appdata) = std::env::var("APPDATA") {
        let dir = PathBuf::from(appdata).join("Goffice");
        let _ = std::fs::create_dir_all(&dir);
        return dir.join("tauri-instance.json");
    }
    std::env::temp_dir().join("goffice-tauri-instance.json")
}

fn write_instance_lock(port: u16, token: &str) {
    let path = instance_lock_path();
    let data = json!({
        "port": port,
        "token": token,
        "pid": std::process::id(),
    });
    if let Ok(text) = serde_json::to_vec(&data) {
        let _ = std::fs::write(path, text);
    }
}

fn remove_instance_lock_if_owned() {
    let path = instance_lock_path();
    let Ok(bytes) = std::fs::read(&path) else {
        return;
    };
    let Ok(val) = serde_json::from_slice::<Value>(&bytes) else {
        return;
    };
    if val.get("pid").and_then(Value::as_u64) == Some(std::process::id() as u64) {
        let _ = std::fs::remove_file(path);
    }
}

fn try_forward_to_running_instance(launch_paths: &[String]) -> bool {
    use std::io::{Read, Write};
    use std::net::{SocketAddr, TcpStream};
    use std::time::Duration;

    let Ok(bytes) = std::fs::read(instance_lock_path()) else {
        return false;
    };
    let Ok(val) = serde_json::from_slice::<Value>(&bytes) else {
        return false;
    };
    let (Some(port), Some(token)) = (
        val.get("port").and_then(Value::as_u64),
        val.get("token").and_then(Value::as_str),
    ) else {
        return false;
    };
    let addr = SocketAddr::from(([127, 0, 0, 1], port as u16));
    let timeout = Duration::from_millis(800);
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, timeout) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let body = serde_json::to_vec(&json!({ "paths": launch_paths })).unwrap_or_else(|_| b"{}".to_vec());
    let req = format!(
        "POST /api/native/open-files HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nX-Goffice-Token: {token}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    if stream.write_all(req.as_bytes()).is_err() || stream.write_all(&body).is_err() {
        return false;
    }
    let mut resp = [0u8; 256];
    match stream.read(&mut resp) {
        Ok(n) if n > 0 => {
            let head = String::from_utf8_lossy(&resp[..n]);
            head.contains("200 OK")
        }
        _ => false,
    }
}

fn spawn_core_and_navigate(
    app: AppHandle,
    guard: Arc<Mutex<Option<Child>>>,
    native_url: String,
    native_token: String,
    launch_paths: Vec<String>,
) {
    std::thread::spawn(move || {
        use std::io::Write;
        let packaged_res = find_packaged_resources();
        let (node_bin, entry, work_dir) = if let Some(ref res_dir) = packaged_res {
            let bundled_node = res_dir.join("runtime").join("node.exe");
            let node_cmd = if bundled_node.exists() {
                bundled_node
            } else {
                PathBuf::from("node")
            };
            let host_entry = res_dir.join("core").join("core-host.mjs");
            let install_dir = res_dir
                .parent()
                .map(Path::to_path_buf)
                .unwrap_or_else(|| res_dir.clone());
            (node_cmd, host_entry, install_dir)
        } else {
            let root = find_repo_root();
            let host_entry = root.join("apps").join("shell-tauri").join("core").join("core-host.mjs");
            (PathBuf::from("node"), host_entry, root)
        };
        let log_file = Arc::new(Mutex::new(open_core_log_file()));

        let mut cmd = Command::new(&node_bin);
        cmd.arg(&entry);
        for p in &launch_paths {
            cmd.arg(p);
        }
        cmd.current_dir(&work_dir)
            .env("GOFFICE_NATIVE_HOST_URL", &native_url)
            .env("GOFFICE_NATIVE_HOST_TOKEN", &native_token)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        if let Some(ref res_dir) = packaged_res {
            cmd.env("GOFFICE_PACKAGED", "1")
                .env("GOFFICE_RESOURCES_DIR", res_dir)
                .env("NODE_PATH", res_dir.join("core").join("node_modules"));
            if let Ok(exe) = std::env::current_exe() {
                cmd.env("GOFFICE_APP_EXE", exe);
            }
        }

        #[cfg(target_os = "windows")]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(err) => {
                if let Some(win) = app.get_webview_window("main") {
                    let msg = format!("启动 Core Host 失败: {err}");
                    let _ = win.eval(&format!(
                        "document.getElementById('err').textContent = {};",
                        serde_json::to_string(&msg).unwrap_or_else(|_| "\"error\"".to_string())
                    ));
                }
                return;
            }
        };

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        if let Ok(mut slot) = guard.lock() {
            *slot = Some(child);
        }

        // Drain stderr continuously so the pipe buffer never blocks Node.
        if let Some(err_stream) = stderr {
            let log_err = Arc::clone(&log_file);
            std::thread::spawn(move || {
                let reader = BufReader::new(err_stream);
                for line in reader.lines().map_while(Result::ok) {
                    if let Ok(mut f_slot) = log_err.lock() {
                        if let Some(f) = f_slot.as_mut() {
                            let _ = writeln!(f, "[stderr] {line}");
                        }
                    }
                }
            });
        }

        // Drain stdout continuously and navigate once GOFFICE_CORE_READY arrives.
        if let Some(out) = stdout {
            let reader = BufReader::new(out);
            let mut navigated = false;
            for line in reader.lines().map_while(Result::ok) {
                if let Ok(mut f_slot) = log_file.lock() {
                    if let Some(f) = f_slot.as_mut() {
                        let _ = writeln!(f, "[stdout] {line}");
                    }
                }
                if !navigated {
                    if let Some(json_part) = line.strip_prefix("GOFFICE_CORE_READY:") {
                        if let Ok(val) = serde_json::from_str::<Value>(json_part) {
                            if let Some(shell_url) = val.get("shellUrl").and_then(Value::as_str) {
                                if let Some(state) = app.try_state::<LaunchState>() {
                                    if let Ok(mut g) = state.core_url.lock() {
                                        *g = Some(shell_url.to_string());
                                    }
                                    if let (Some(p), Some(tok)) = (
                                        val.get("port").and_then(Value::as_u64),
                                        val.get("token").and_then(Value::as_str),
                                    ) {
                                        if let Ok(mut ep) = state.core_endpoint.lock() {
                                            *ep = Some((p as u16, tok.to_string()));
                                        }
                                        write_instance_lock(p as u16, tok);
                                    }
                                }
                                if let (Some(win), Ok(parsed)) =
                                    (app.get_webview_window("main"), Url::parse(shell_url))
                                {
                                    let _ = win.navigate(parsed);
                                    navigated = true;
                                }
                            }
                        }
                    }
                }
            }
        }
    });
}

fn main() {
    let launch_paths = parse_launch_paths();
    if try_forward_to_running_instance(&launch_paths) {
        return;
    }

    let started_at = Instant::now();
    let core_child = Arc::new(Mutex::new(None));
    let core_child_for_setup = Arc::clone(&core_child);
    let core_child_for_exit = Arc::clone(&core_child);
    let launch_paths_for_setup = launch_paths.clone();

    let app = tauri::Builder::default()
        .manage(LaunchState {
            started_at,
            core_url: Mutex::new(None),
            core_endpoint: Mutex::new(None),
            allow_close: Arc::new(AtomicBool::new(false)),
        })
        .manage(CoreChildGuard(Arc::clone(&core_child)))
        .invoke_handler(tauri::generate_handler![host_runtime_info])
        .setup(move |app| {
            let handle = app.handle().clone();
            let (native_url, native_token) = start_native_callback_server(handle.clone())
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
            spawn_core_and_navigate(
                handle,
                core_child_for_setup,
                native_url,
                native_token,
                launch_paths_for_setup,
            );
            Ok(())
        })
        .on_window_event(move |window, event| {
            if window.label() != "main" {
                return;
            }
            match event {
                WindowEvent::CloseRequested { api, .. } => {
                    if let Some(state) = window.app_handle().try_state::<LaunchState>() {
                        if state.allow_close.load(Ordering::SeqCst) {
                            return;
                        }
                        if let Ok(ep) = state.core_endpoint.lock() {
                            if let Some((port, token)) = ep.clone() {
                                api.prevent_close();
                                let handle = window.app_handle().clone();
                                let allow = Arc::clone(&state.allow_close);
                                std::thread::spawn(move || {
                                    let sent = post_core_json(
                                        port,
                                        &token,
                                        "/api/native/close-requested",
                                        &json!({}),
                                    );
                                    if !sent {
                                        allow.store(true, Ordering::SeqCst);
                                        if let Some(win) = handle.get_webview_window("main") {
                                            let _ = win.close();
                                        }
                                    }
                                });
                            }
                        }
                    }
                }
                WindowEvent::Destroyed => {
                    remove_instance_lock_if_owned();
                    CoreChildGuard(Arc::clone(&core_child_for_exit)).kill();
                }
                WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) => {
                    let path_strings: Vec<String> = paths
                        .iter()
                        .map(|p| p.to_string_lossy().to_string())
                        .collect();
                    if !path_strings.is_empty() {
                        if let Some(state) = window.app_handle().try_state::<LaunchState>() {
                            if let Ok(ep) = state.core_endpoint.lock() {
                                if let Some((port, token)) = ep.clone() {
                                    std::thread::spawn(move || {
                                        post_core_json(
                                            port,
                                            &token,
                                            "/api/native/drop",
                                            &json!({ "paths": path_strings }),
                                        );
                                    });
                                }
                            }
                        }
                    }
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Goffice Tauri shell");

    app.run(move |_handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            remove_instance_lock_if_owned();
            CoreChildGuard(Arc::clone(&core_child)).kill();
        }
    });
}
