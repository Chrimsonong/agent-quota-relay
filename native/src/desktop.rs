#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
use relay_core::{config, recommendations, registry, rewards, storage, Relay};
use serde_json::{json, Value};
use std::{env, fs, path::PathBuf};
use tauri::Manager;

fn autostart_command() -> Option<String> {
    let exe = env::current_exe().ok()?;
    Some(format!("\"{}\" --hidden", exe.display()))
}

fn reg(args: &[&str]) -> Option<std::process::Output> {
    use std::os::windows::process::CommandExt;
    let path = PathBuf::from(env::var_os("SystemRoot")?).join("System32/reg.exe");
    std::process::Command::new(path)
        .args(args)
        .creation_flags(0x08000000)
        .output()
        .ok()
}
const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
const RUN_VALUE: &str = "AgentQuotaRelayNative";
fn autostart_enabled() -> bool {
    reg(&["query", RUN_KEY, "/v", RUN_VALUE]).is_some_and(|o| {
        o.status.success()
            && autostart_command().is_some_and(|s| String::from_utf8_lossy(&o.stdout).contains(&s))
    })
}
fn autostart_set(enabled: bool) -> bool {
    let output = if enabled {
        let Some(command) = autostart_command() else {
            return false;
        };
        reg(&[
            "add", RUN_KEY, "/v", RUN_VALUE, "/t", "REG_SZ", "/d", &command, "/f",
        ])
    } else {
        reg(&["delete", RUN_KEY, "/v", RUN_VALUE, "/f"])
    };
    output.is_some_and(|o| o.status.success())
}
fn open_console(app: &tauri::AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("console") {
        w.show()
            .and_then(|_| w.set_focus())
            .map_err(|e| e.to_string())
    } else {
        tauri::WebviewWindowBuilder::new(
            app,
            "console",
            tauri::WebviewUrl::App("console.html".into()),
        )
        .title("Agent Quota Relay · 本机控制台")
        .inner_size(1150., 780.)
        .min_inner_size(720., 480.)
        .build()
        .map(|_| ())
        .map_err(|e| e.to_string())
    }
}

fn host_key(path: &std::path::Path) -> String {
    path.canonicalize()
        .unwrap_or_else(|_| path.to_path_buf())
        .to_string_lossy()
        .trim_start_matches(r"\\?\")
        .to_lowercase()
}

struct Host {
    id: String,
    label: String,
    relay: Relay,
}

fn discover() -> Vec<Host> {
    let user = PathBuf::from(
        env::var_os("USERPROFILE")
            .or_else(|| env::var_os("HOME"))
            .expect("home"),
    );
    let location =
        |key: &str, fallback: PathBuf| env::var_os(key).map(PathBuf::from).unwrap_or(fallback);
    let codex = location("CODEX_HOME", user.join(".codex")).join("agent-bridge");
    let mut hosts = vec![Host {
        id: "codex".into(),
        label: "Codex".into(),
        relay: Relay {
            home: codex,
            host: Some("codex".into()),
        },
    }];
    let open = location("XDG_CONFIG_HOME", user.join(".config")).join("opencode");
    let claude = location("CLAUDE_CONFIG_DIR", user.clone()).join(".claude.json");
    for (id, label, path, ptr) in [
        (
            "opencode",
            "OpenCode",
            open.join("opencode.json"),
            "/mcp/agent-bridge",
        ),
        ("claude", "Claude Code", claude, "/mcpServers/agent-bridge"),
    ] {
        let settings = storage::read(&path).ok().flatten().unwrap_or_default();
        let entry = settings.pointer(ptr).unwrap_or(&Value::Null);
        let vars = entry.get("env").unwrap_or(&entry["environment"]);
        let home = match vars["AGENT_BRIDGE_HOME"].as_str() {
            Some(path)
                if PathBuf::from(path).is_absolute()
                    || path.starts_with("~/")
                    || path.starts_with("~\\") =>
            {
                config::bridge_home(&user, None, Some(path.as_ref())).ok()
            }
            _ if id == "opencode" => Some(open.join("agent-bridge/state")).filter(|p| p.exists()),
            _ => None,
        };
        if let Some(home) = home {
            let shared = hosts
                .iter()
                .find(|h| host_key(&h.relay.home) == host_key(&home));
            let host = vars["AGENT_BRIDGE_HOST"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .or_else(|| shared.and_then(|h| h.relay.host.as_deref()))
                .unwrap_or(id)
                .trim()
                .to_lowercase();
            hosts.push(Host {
                id: id.into(),
                label: label.into(),
                relay: Relay {
                    home,
                    host: Some(host),
                },
            });
        }
    }
    if env::var_os("AGENT_BRIDGE_HOME").is_some() {
        let relay = Relay::from_env();
        if !hosts
            .iter()
            .any(|h| host_key(&h.relay.home) == host_key(&relay.home))
        {
            hosts.push(Host {
                id: "custom".into(),
                label: "自定义主控".into(),
                relay,
            })
        }
    }
    if let Ok(reg) = registry::load(&registry::path()) {
        if reg["enabled"] == true {
            for (id, c) in reg["controllers"].as_object().unwrap() {
                let home = PathBuf::from(c["bridgeHome"].as_str().unwrap());
                if !hosts
                    .iter()
                    .any(|h| h.id == *id || host_key(&h.relay.home) == host_key(&home))
                {
                    hosts.push(Host {
                        id: id.clone(),
                        label: c["label"].as_str().unwrap_or(id).into(),
                        relay: Relay {
                            home,
                            host: Some(id.clone()),
                        },
                    })
                }
            }
        }
    }
    hosts
}

fn registry_request(p: &Value) -> Result<Value, String> {
    registry::request(p)
}

fn summary(r: &Value, details: bool) -> Value {
    recommendations::summarize(r, r["id"].as_str().unwrap_or(""), details)
}

fn dashboard(relay: &Relay, console: bool) -> Result<Value, String> {
    let raw = storage::read(&relay.home.join("config.json"))?;
    let revision = storage::revision(raw.as_ref().unwrap_or(&Value::Null));
    let reg = registry::load(&registry::path())?;
    let cfg = config::effective_config(raw.as_ref(), Some(&reg))?;
    let rewards = rewards::view(&rewards::path())?;
    let status = relay.observed_status(&cfg, &Value::Null)?;
    let recommendation =
        recommendations::recommendations(&relay.home, status["adapters"].as_array().unwrap())?;
    let reminder = if console {
        rewards::reminder_status().unwrap_or(json!({"supported":false,"registered":false}))
    } else {
        json!({"supported":false,"registered":false})
    };
    let mut ids = Vec::new();
    match fs::read_dir(relay.home.join("runs")) {
        Ok(entries) => {
            for entry in entries.flatten() {
                if entry.file_type().is_ok_and(|t| t.is_dir()) {
                    ids.push(entry.file_name().to_string_lossy().into_owned())
                }
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
        Err(e) => return Err(e.to_string()),
    }
    ids.sort_unstable();
    let runs: Vec<_> = ids
        .iter()
        .rev()
        .take(40)
        .filter_map(|id| relay.run(id).ok())
        .map(|r| summary(&r, false))
        .collect();
    let mut models = json!({});
    for id in config::agent_ids(&cfg) {
        for mode in ["read", "write"] {
            let list = cfg["adapters"][&id]["models"][mode]
                .as_array()
                .cloned()
                .unwrap_or_default();
            models[&id][mode] = json!(list);
        }
    }
    Ok(
        json!({"revision":revision,"rewards":rewards,"recommendations":recommendation,"reminder":reminder,"runs":runs,"adapters":status["adapters"],"settings":{"routing":cfg["routing"],"models":models,
        "lowQuotaStages":cfg["preferences"]["lowQuotaStages"]}}),
    )
}

#[tauri::command]
async fn relay(window: tauri::WebviewWindow, channel: String, payload: Value) -> Value {
    let fail = |code: &str, message: &str| json!({"ok":false,"error":{"code":code,"message":message,"retryable":false}});
    let origin_ok = window.url().ok().is_some_and(|url| {
        let local = matches!(
            (url.scheme(), url.host_str()),
            ("http" | "https", Some("tauri.localhost")) | ("tauri", Some("localhost"))
        );
        let path = url.path();
        local
            && match window.label() {
                "main" => matches!(path, "/" | "/index.html"),
                "console" => path == "/console.html",
                _ => false,
            }
    });
    if !matches!(window.label(), "main" | "console")
        || !origin_ok
        || payload.to_string().len() > 96 * 1024
        || !payload.is_object()
    {
        return fail("INVALID", "请求无效");
    }
    let hosts = discover();
    let result = match channel.as_str() {
        #[cfg(all(debug_assertions, feature = "ui-smoke"))]
        "window-decorated" => window
            .is_decorated()
            .map(|decorated| json!({"decorated": decorated}))
            .map_err(|e| e.to_string()),
        #[cfg(all(debug_assertions, feature = "ui-smoke"))]
        "smoke" => {
            println!("WebView {} {}", window.label(), payload);
            if payload["ok"] != true {
                window.app_handle().exit(2);
            } else if window.label() == "console" {
                window.app_handle().exit(0);
            }
            Ok(Value::Null)
        }
        "console" if window.label() == "main" => {
            open_console(window.app_handle()).map(|_| Value::Null)
        }
        "drag-panel" if window.label() == "main" => window
            .start_dragging()
            .map(|_| Value::Null)
            .map_err(|e| e.to_string()),
        "registry" if window.label() == "console" => registry_request(&payload),
        "hosts" => Ok(
            json!({"hosts":hosts.iter().map(|h|json!({"id":h.id,"label":h.label,"host":h.relay.host})).collect::<Vec<_>>()}),
        ),
        "hide" => window
            .hide()
            .map(|_| Value::Null)
            .map_err(|_| "hide".to_string()),
        "quit" => {
            window.app_handle().exit(0);
            Ok(Value::Null)
        }
        "dashboard" | "run" | "run-cancel" | "reward" | "settings" | "probe" => {
            let Some(host) = hosts.iter().find(|h| payload["hostId"] == h.id) else {
                return fail("NOT_FOUND", "主控不存在");
            };
            if channel == "dashboard" {
                dashboard(&host.relay, window.label() == "console")
            } else if channel == "probe" {
                host.relay
                    .probe(payload["adapterId"].as_str().unwrap_or(""))
            } else if channel == "reward" {
                if payload["action"] == "reminder" {
                    if window.label() != "console" {
                        return fail("INVALID", "仅控制台可编辑提醒");
                    }
                    let cli = env::current_exe()
                        .map(|p| p.with_file_name("agent-bridge.exe"))
                        .unwrap_or_default();
                    rewards::configure_reminder(&rewards::path(), &payload["settings"], &cli)
                        .map(|value| json!({"rewards":value}))
                } else {
                    rewards::change(
                        &rewards::path(),
                        payload["platform"].as_str().unwrap_or(""),
                        payload["action"].as_str().unwrap_or(""),
                    )
                }
            } else if channel == "settings" {
                if window.label() != "console" {
                    return fail("INVALID", "仅控制台可编辑配置");
                }
                storage::settings(&host.relay.home, &payload)
            } else if channel == "run-cancel" {
                host.relay.cancel(payload["runId"].as_str().unwrap_or(""))
            } else {
                host.relay
                    .run(payload["runId"].as_str().unwrap_or(""))
                    .map(|r| summary(&r, true))
            }
        }
        _ => return fail("INVALID", "此操作尚未接入原生客户端"),
    };
    match result {
        Ok(data) => json!({"ok":true,"data":data}),
        Err(e) if e == "conflict" => fail("CONFLICT", "配置已更改，请重新加载"),
        Err(_) => fail("OPERATION_FAILED", "操作失败，请检查配置和运行记录"),
    }
}

fn main() {
    if env::args().nth(1).as_deref() == Some("__exec") {
        std::process::exit(relay_core::process::helper().unwrap_or(1))
    }
    tauri::Builder::default()
        .on_page_load(|_window, _payload| {
            #[cfg(all(debug_assertions, feature = "ui-smoke"))]
            if matches!(_payload.event(), tauri::webview::PageLoadEvent::Finished) {
                _window
                    .eval(include_str!("../tests/webview.js"))
                    .expect("WebView test");
            }
        })
        .setup(|app| {
            use tauri::menu::{CheckMenuItem, Menu, MenuItem};
            let icon = app
                .default_window_icon()
                .ok_or("Missing application icon")?
                .clone();
            let panel = MenuItem::with_id(app, "panel", "打开面板", true, None::<&str>)?;
            let console = MenuItem::with_id(app, "console", "本机控制台", true, None::<&str>)?;
            let refresh = MenuItem::with_id(app, "refresh", "刷新宿主列表", true, None::<&str>)?;
            let reset = MenuItem::with_id(app, "reset", "重置面板位置", true, None::<&str>)?;
            let startup = CheckMenuItem::with_id(
                app,
                "startup",
                "开机自启",
                !cfg!(debug_assertions),
                autostart_enabled(),
                None::<&str>,
            )?;
            let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu =
                Menu::with_items(app, &[&panel, &console, &refresh, &reset, &startup, &quit])?;
            if env::args().any(|s| s == "--console") {
                open_console(app.handle())?;
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.hide();
                }
            } else if env::args().any(|s| s == "--hidden") {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.hide();
                }
            }
            tauri::tray::TrayIconBuilder::new()
                .icon(icon)
                .tooltip("Agent Quota Relay")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(move |app, event| {
                    let main = app.get_webview_window("main");
                    match event.id().as_ref() {
                        "panel" => {
                            if let Some(w) = main {
                                let _ = w.show();
                                let _ = w.set_focus();
                            }
                        }
                        "console" => {
                            let _ = open_console(app);
                        }
                        "refresh" => {
                            if let Some(w) = main {
                                let _ = w.eval("window.location.reload()");
                            }
                        }
                        "reset" => {
                            if let Some(w) = main {
                                let _ = w.center();
                                let _ = w.show();
                                let _ = w.set_focus();
                            }
                        }
                        "startup" if !cfg!(debug_assertions) => {
                            let _ = autostart_set(!autostart_enabled());
                            let _ = startup.set_checked(autostart_enabled());
                        }
                        "quit" => app.exit(0),
                        _ => (),
                    }
                })
                .on_tray_icon_event(|tray, event| {
                    if let tauri::tray::TrayIconEvent::Click {
                        button: tauri::tray::MouseButton::Left,
                        button_state: tauri::tray::MouseButtonState::Up,
                        ..
                    } = event
                    {
                        if let Some(w) = tray.app_handle().get_webview_window("main") {
                            if w.is_visible().unwrap_or(false) {
                                let _ = w.hide();
                            } else {
                                let _ = w.show();
                                let _ = w.set_focus();
                            }
                        }
                    }
                })
                .build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                match event {
                    tauri::WindowEvent::CloseRequested { api, .. } => {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                    tauri::WindowEvent::Focused(false) => {
                        // Give a tray click or a quick refocus time to finish before hiding.
                        let panel = window.clone();
                        std::thread::spawn(move || {
                            std::thread::sleep(std::time::Duration::from_millis(150));
                            if matches!(panel.is_focused(), Ok(false)) {
                                let _ = panel.hide();
                            }
                        });
                    }
                    _ => {}
                }
            }
        })
        .invoke_handler(tauri::generate_handler![relay])
        .run(tauri::generate_context!())
        .expect("Tauri startup failed");
}
