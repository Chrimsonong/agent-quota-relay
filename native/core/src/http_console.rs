use crate::{config, recommendations, registry, rewards, storage, Relay};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    env,
    io::{self, BufRead, BufReader, Read, Write},
    net::{Ipv4Addr, TcpListener, TcpStream},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Arc,
    thread,
    time::{Duration, Instant},
};

const MAX_BODY: usize = 96 * 1024;
const MAX_HEADERS: usize = 32 * 1024;
const MAX_CONNECTIONS: usize = 16;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

fn asset(path: &str) -> Option<(&'static str, &'static [u8])> {
    Some(match path {
        "/" => (
            "text/html; charset=utf-8",
            include_bytes!("../../../plugins/agent-quota-relay/server/console/index.html"),
        ),
        "/assets/app.mjs" => (
            "text/javascript; charset=utf-8",
            include_bytes!("../../../plugins/agent-quota-relay/server/console/app.mjs"),
        ),
        "/assets/style.css" => (
            "text/css; charset=utf-8",
            include_bytes!("../../../plugins/agent-quota-relay/server/console/style.css"),
        ),
        "/assets/tabler.min.css" => (
            "text/css; charset=utf-8",
            include_bytes!(
                "../../../plugins/agent-quota-relay/server/console/vendor/tabler.min.css"
            ),
        ),
        _ => return None,
    })
}

#[derive(Debug)]
struct Request {
    method: String,
    path: String,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
}

#[derive(Debug)]
struct Response {
    status: u16,
    content_type: &'static str,
    body: Vec<u8>,
}

fn response(status: u16, value: Value) -> Response {
    Response {
        status,
        content_type: "application/json; charset=utf-8",
        body: value.to_string().into_bytes(),
    }
}

fn error(status: u16, code: &'static str, message: &'static str) -> Response {
    response(status, json!({"error":code,"message":message}))
}

fn bad_request() -> Response {
    error(400, "invalid-input", "请检查提交的数据。")
}
fn origin_error() -> Response {
    error(403, "invalid-origin", "此请求不来自本机控制台。")
}
fn not_found() -> Response {
    error(404, "not-found", "未找到此操作或记录。")
}
fn unavailable() -> Response {
    error(
        500,
        "operation-failed",
        "本机桥接器未能完成操作，请检查对应主控的配置。",
    )
}

fn timeout_error() -> Response {
    error(504, "timeout", "本机桥接器未在预期时间内完成操作。")
}

fn operation_error(detail: &str) -> Response {
    let detail = detail.to_lowercase();
    if detail.contains("conflict") || detail.contains("settings changed") {
        error(409, "conflict", "配置已被另一个会话修改。请刷新后再保存。")
    } else if detail.contains("busy") || detail.contains("lock unavailable") {
        error(
            409,
            "busy",
            "当前正在更新配置或已有派活在运行，请稍后再试。",
        )
    } else if detail.contains("invalid configuration") || detail.contains("config.json") {
        error(
            500,
            "config-invalid",
            "无法加载当前主控的 config.json，请修复配置格式后重试。",
        )
    } else if detail.contains("timeout") {
        timeout_error()
    } else {
        unavailable()
    }
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        408 => "Request Timeout",
        409 => "Conflict",
        413 => "Payload Too Large",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        _ => "Internal Server Error",
    }
}

impl Response {
    fn write(&self, stream: &mut impl Write) -> io::Result<()> {
        write!(stream,"HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\nContent-Security-Policy: {}\r\n\r\n",
            self.status,reason(self.status),self.content_type,self.body.len(),CSP)?;
        stream.write_all(&self.body)?;
        stream.flush()
    }
}

fn line(reader: &mut impl BufRead, remaining: usize) -> Result<String, Response> {
    let mut bytes = Vec::new();
    reader
        .take((remaining + 1) as u64)
        .read_until(b'\n', &mut bytes)
        .map_err(|err| {
            if matches!(
                err.kind(),
                io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
            ) {
                error(408, "timeout", "请求超时。")
            } else {
                bad_request()
            }
        })?;
    if bytes.len() > remaining || !bytes.ends_with(b"\r\n") {
        return Err(bad_request());
    }
    bytes.truncate(bytes.len() - 2);
    String::from_utf8(bytes).map_err(|_| bad_request())
}

fn request(reader: &mut impl BufRead) -> Result<Request, Response> {
    let start = Instant::now();
    let first = line(reader, MAX_HEADERS)?;
    let mut parts = first.split(' ');
    let method = parts.next().ok_or_else(bad_request)?;
    let target = parts.next().ok_or_else(bad_request)?;
    if !matches!(method, "GET" | "POST" | "PUT" | "DELETE" | "HEAD")
        || parts.next() != Some("HTTP/1.1")
        || parts.next().is_some()
    {
        return Err(bad_request());
    }
    // The application sends only literal origin-form routes. Reject encoded
    // slashes, absolute URLs, fragments, dot segments and backslashes.
    if !target.starts_with('/')
        || target.starts_with("//")
        || target.contains(['%', '\\', '#', '?'])
        || target.chars().any(|ch| ch.is_ascii_control() || ch == ' ')
        || target.split('/').any(|part| matches!(part, "." | ".."))
    {
        return Err(origin_error());
    }
    let mut total = first.len() + 2;
    let mut headers = BTreeMap::new();
    loop {
        if start.elapsed() > REQUEST_TIMEOUT {
            return Err(error(408, "timeout", "请求超时。"));
        }
        let next = line(reader, MAX_HEADERS.saturating_sub(total))?;
        total += next.len() + 2;
        if next.is_empty() {
            break;
        }
        let (name, value) = next.split_once(':').ok_or_else(bad_request)?;
        if name.is_empty()
            || !name.bytes().all(|b| {
                b.is_ascii_alphanumeric()
                    || matches!(
                        b,
                        b'!' | b'#'
                            | b'$'
                            | b'%'
                            | b'&'
                            | b'\''
                            | b'*'
                            | b'+'
                            | b'-'
                            | b'.'
                            | b'^'
                            | b'_'
                            | b'`'
                            | b'|'
                            | b'~'
                    )
            })
            || value.chars().any(|ch| ch.is_ascii_control() && ch != '\t')
        {
            return Err(bad_request());
        }
        let name = name.to_ascii_lowercase();
        if headers.insert(name, value.trim().to_owned()).is_some() {
            return Err(bad_request());
        }
    }
    if headers.contains_key("transfer-encoding") || headers.contains_key("expect") {
        return Err(bad_request());
    }
    let size = match headers.get("content-length") {
        None => 0,
        Some(value) if !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()) => {
            value.parse::<usize>().map_err(|_| bad_request())?
        }
        _ => return Err(bad_request()),
    };
    if size > MAX_BODY {
        return Err(error(413, "invalid-input", "请求内容过大。"));
    }
    if matches!(method, "GET" | "HEAD") && size != 0 {
        return Err(bad_request());
    }
    if size != 0
        && !headers.get("content-type").is_some_and(|value| {
            value
                .split(';')
                .next()
                .is_some_and(|value| value.trim().eq_ignore_ascii_case("application/json"))
        })
    {
        return Err(bad_request());
    }
    let mut body = vec![0; size];
    reader.read_exact(&mut body).map_err(|_| bad_request())?;
    if start.elapsed() > REQUEST_TIMEOUT {
        return Err(error(408, "timeout", "请求超时。"));
    }
    Ok(Request {
        method: method.into(),
        path: target.into(),
        headers,
        body,
    })
}

fn authorized(value: Option<&String>, token: &str) -> bool {
    let Some(provided) = value.and_then(|value| value.strip_prefix("Bearer ")) else {
        return false;
    };
    if provided.len() != 64
        || token.len() != 64
        || !provided
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    {
        return false;
    }
    provided
        .bytes()
        .zip(token.bytes())
        .fold(0u8, |different, (left, right)| different | (left ^ right))
        == 0
}

fn check_origin(
    request: &Request,
    address: &str,
    origin: &str,
    token: &str,
) -> Result<(), Response> {
    if request.headers.get("host").map(String::as_str) != Some(address)
        || request
            .headers
            .get("origin")
            .is_some_and(|value| value != origin)
    {
        return Err(origin_error());
    }
    if !request.path.starts_with("/api/") {
        return Ok(());
    }
    if request
        .headers
        .get("sec-fetch-site")
        .is_some_and(|value| value != "same-origin")
        || (!matches!(request.method.as_str(), "GET" | "HEAD")
            && request.headers.get("origin").map(String::as_str) != Some(origin))
    {
        return Err(origin_error());
    }
    if !authorized(request.headers.get("authorization"), token) {
        return Err(error(
            401,
            "launch-required",
            "请使用启动器提供的链接打开控制台。",
        ));
    }
    Ok(())
}

fn json_body(request: &Request) -> Result<Value, Response> {
    if !request.headers.get("content-type").is_some_and(|value| {
        value
            .split(';')
            .next()
            .is_some_and(|value| value.trim().eq_ignore_ascii_case("application/json"))
    }) {
        return Err(bad_request());
    }
    let body: Value = serde_json::from_slice(&request.body).map_err(|_| bad_request())?;
    if !body.is_object() {
        return Err(bad_request());
    }
    Ok(body)
}

fn valid_id(id: &str, max: usize, dots: bool) -> bool {
    id.len() <= max
        && id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && id.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_') || (dots && byte == b'.')
        })
}

struct Host {
    id: String,
    label: String,
    home: PathBuf,
    host: Option<String>,
    shared_with: Option<String>,
    custom: bool,
}

fn location(path: &Path) -> PathBuf {
    let resolved = path
        .canonicalize()
        .unwrap_or_else(|_| std::path::absolute(path).unwrap_or_else(|_| path.to_owned()));
    #[cfg(windows)]
    if let Some(stripped) = resolved.to_str().and_then(|s| s.strip_prefix("\\\\?\\")) {
        return PathBuf::from(stripped);
    }
    resolved
}

fn same_home(a: &Path, b: &Path) -> bool {
    let a = location(a);
    let b = location(b);
    if cfg!(windows) {
        a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase()
    } else {
        a == b
    }
}

fn expand(path: &str, user: &Path) -> PathBuf {
    if path == "~" {
        return user.to_owned();
    }
    if let Some(rest) = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")) {
        user.join(rest)
    } else {
        PathBuf::from(path)
    }
}

fn registered_state(entry: &Value, user: &Path) -> Option<(PathBuf, Option<String>)> {
    let settings = entry.get("env").or_else(|| entry.get("environment"))?;
    let home = expand(settings["AGENT_BRIDGE_HOME"].as_str()?, user);
    if !home.is_absolute() {
        return None;
    }
    let host = settings["AGENT_BRIDGE_HOST"]
        .as_str()
        .map(str::trim)
        .filter(|host| !host.is_empty())
        .map(str::to_ascii_lowercase)
        .filter(|host| valid_id(host, 64, true));
    Some((location(&home), host))
}

fn process_user() -> Result<PathBuf, String> {
    env::var_os("USERPROFILE")
        .or_else(|| env::var_os("HOME"))
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or("User directory not available".into())
}

fn hosts(relay: &Relay) -> Result<Vec<Host>, String> {
    let user = process_user()?;
    let codex = env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| user.join(".codex"))
        .join("agent-bridge");
    let mut hosts = vec![Host {
        id: "codex".into(),
        label: "Codex".into(),
        home: location(&codex),
        host: Some("codex".into()),
        shared_with: None,
        custom: false,
    }];
    let open = env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .unwrap_or_else(|| user.join(".config"))
        .join("opencode");
    let conf = storage::read(&open.join("opencode.json"))
        .ok()
        .flatten()
        .unwrap_or_default();
    let entry = registered_state(&conf["mcp"]["agent-bridge"], &user);
    let default_open = open.join("agent-bridge").join("state");
    if entry.is_some() || default_open.exists() {
        let (home, host) = entry.unwrap_or((location(&default_open), None));
        hosts.push(Host {
            id: "opencode".into(),
            label: "OpenCode".into(),
            home,
            host: host.or(Some("opencode".into())),
            shared_with: None,
            custom: false,
        });
    }
    let claude_dir = env::var_os("CLAUDE_CONFIG_DIR")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .unwrap_or(user);
    let conf = storage::read(&claude_dir.join(".claude.json"))
        .ok()
        .flatten()
        .unwrap_or_default();
    if let Some((home, host)) = registered_state(&conf["mcpServers"]["agent-bridge"], &claude_dir) {
        let shared = hosts
            .iter()
            .find(|candidate| same_home(&candidate.home, &home));
        let host = host
            .or_else(|| shared.and_then(|host| host.host.clone()))
            .or(Some("claude".into()));
        let shared_with = shared.map(|host| host.label.clone());
        hosts.push(Host {
            id: "claude".into(),
            label: "Claude Code".into(),
            home,
            host,
            shared_with,
            custom: false,
        });
    }
    if !hosts.iter().any(|host| same_home(&host.home, &relay.home)) {
        hosts.push(Host {
            id: "custom".into(),
            label: "自定义主控".into(),
            home: location(&relay.home),
            host: relay.host.clone(),
            shared_with: None,
            custom: true,
        });
    }
    let reg = registry::load(&registry::path())?;
    if reg["enabled"] == true {
        for (id, controller) in reg["controllers"].as_object().into_iter().flatten() {
            let Some(home) = controller["bridgeHome"]
                .as_str()
                .map(PathBuf::from)
                .filter(|path| path.is_absolute())
            else {
                continue;
            };
            if hosts
                .iter()
                .any(|host| host.id == *id || same_home(&host.home, &home))
            {
                continue;
            }
            hosts.push(Host {
                id: id.clone(),
                label: controller["label"].as_str().unwrap_or(id).into(),
                home: location(&home),
                host: Some(id.clone()),
                shared_with: None,
                custom: true,
            });
        }
    }
    Ok(hosts)
}

impl Host {
    fn relay(&self) -> Relay {
        Relay {
            home: self.home.clone(),
            host: self.host.clone(),
        }
    }
    fn view(&self) -> Value {
        let mut view =
            json!({"id":self.id,"label":self.label,"bridgeHome":self.home,"host":self.host});
        if let Some(shared) = &self.shared_with {
            view["sharedWith"] = json!(shared);
        }
        if self.custom {
            view["kind"] = json!("custom");
        }
        view
    }
}

fn settings_view(relay: &Relay) -> Result<Value, String> {
    let cfg = relay.config()?;
    let raw = storage::read(&relay.home.join("config.json"))?.unwrap_or(Value::Null);
    let mut models = json!({});
    for id in config::agent_ids(&cfg) {
        for mode in ["read", "write"] {
            let list: Vec<_> = cfg["adapters"][&id]["models"][mode]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            models[&id][mode] = json!(list);
        }
    }
    Ok(
        json!({"revision":storage::revision(&raw),"settings":{"routing":cfg["routing"],"models":models,"lowQuotaStages":cfg["preferences"]["lowQuotaStages"]==true}}),
    )
}

fn recent_runs(relay: &Relay) -> Result<Vec<Value>, String> {
    let ids = recommendations::recent_run_ids(&relay.home)?;
    let mut runs = Vec::new();
    for id in ids.iter().rev().take(60) {
        if let Ok(run) = relay.run(id) {
            runs.push(recommendations::summarize(&run, id, false));
        }
    }
    runs.sort_by(|left, right| right["updatedAt"].as_str().cmp(&left["updatedAt"].as_str()));
    Ok(runs)
}

fn dashboard(relay: &Relay) -> Result<Value, String> {
    let mut view = settings_view(relay)?;
    let status = relay.call("bridge_status", &Value::Null)?;
    let mut adapter_views = Vec::new();
    for adapter in status["adapters"].as_array().into_iter().flatten() {
        let mut item = json!({});
        for key in [
            "id",
            "label",
            "installed",
            "disabled",
            "currentHost",
            "auth",
            "ready",
            "transport",
            "capabilities",
            "permissions",
            "source",
            "quotaStatus",
        ] {
            item[key] = adapter[key].clone();
        }
        item["cooldown"] = if adapter["cooldown"].is_object() {
            json!({"kind":adapter["cooldown"]["kind"],"until":adapter["cooldown"]["until"]})
        } else {
            Value::Null
        };
        item["lastError"] = if adapter["lastError"].is_object() {
            json!({"kind":adapter["lastError"]["kind"]})
        } else {
            Value::Null
        };
        adapter_views.push(item);
    }
    let history = recent_runs(relay)?;
    let now = chrono::Utc::now().timestamp_millis();
    view["recommendations"] = json!({"read":recommendations::recommend_from_runs(&history,&adapter_views,"read",now),
        "write":recommendations::recommend_from_runs(&history,&adapter_views,"write",now)});
    let runs: Vec<_> = history
        .into_iter()
        .take(20)
        .map(|mut run| {
            if let Some(object) = run.as_object_mut() {
                object.remove("attempts");
            }
            run
        })
        .collect();
    view["runs"] = json!(runs);
    view["adapters"] = json!(adapter_views);
    view["rewards"] = rewards::view(&rewards::path())?;
    view["reminder"] =
        rewards::reminder_status().unwrap_or(json!({"supported":false,"registered":false}));
    Ok(view)
}

fn registry_route(request: &Request) -> Response {
    let segments: Vec<_> = request.path.split('/').collect();
    let payload = match (request.method.as_str(), segments.as_slice()) {
        ("GET", ["", "api", "registry"]) => json!({"method":"GET"}),
        ("POST", ["", "api", "registry", "enabled"]) => {
            let body = match json_body(request) {
                Ok(body) => body,
                Err(error) => return error,
            };
            if !body["enabled"].is_boolean() {
                return error(400, "invalid-registry", "enabled 必须为布尔值。");
            }
            json!({"method":"POST","kind":"enabled","enabled":body["enabled"]})
        }
        ("POST", ["", "api", "registry", kind @ ("agents" | "controllers")]) => {
            let body = match json_body(request) {
                Ok(body) => body,
                Err(error) => return error,
            };
            if !body["definition"].is_object() {
                return error(400, "invalid-registry", "缺少 definition。");
            }
            json!({"method":"POST","kind":kind,"definition":body["definition"]})
        }
        ("DELETE", ["", "api", "registry", kind @ ("agents" | "controllers"), id])
            if valid_id(id, 64, true) && request.body.is_empty() =>
        {
            json!({"method":"DELETE","kind":kind,"id":id})
        }
        _ => return not_found(),
    };
    match registry::request(&payload) {
        Ok(mut value) => {
            // The local UI edits validated definitions; the registry's backing
            // file location is internal and never needed by the page.
            if let Some(object) = value.as_object_mut() {
                object.remove("path");
            }
            if payload["method"] == "POST"
                && matches!(payload["kind"].as_str(), Some("agents" | "controllers"))
            {
                let id = payload["definition"]["id"]
                    .as_str()
                    .unwrap_or("")
                    .trim()
                    .to_lowercase();
                if let Some(saved) = value[payload["kind"].as_str().unwrap()].get(&id) {
                    return response(200, saved.clone());
                }
            }
            response(200, value)
        }
        Err(detail) if detail.contains("lock unavailable") => operation_error(&detail),
        Err(_) => error(
            400,
            "invalid-registry",
            "Agent 或主控定义无效。请检查 ID、命令、模型和权限设置。",
        ),
    }
}

fn host_route(relay: &Relay, request: &Request, route: &[&str]) -> Response {
    let result = match (request.method.as_str(), route) {
        ("GET", []) => dashboard(relay),
        ("GET", ["runs", id]) if valid_id(id, 120, false) => match relay.run(id) {
            Ok(run) => Ok(recommendations::summarize(&run, id, true)),
            Err(detail)
                if detail == "Run not found."
                    || detail == "Run id mismatch"
                    || detail == "No runs yet."
                    || detail == "Invalid run path" =>
            {
                return not_found()
            }
            Err(detail) => Err(detail),
        },
        ("POST", ["runs", id, "cancel"]) if valid_id(id, 120, false) => {
            if json_body(request).is_err() {
                return bad_request();
            }
            if !matches!(
                recommendations::read_run(&relay.home, id, false),
                Ok(Some(_))
            ) {
                return not_found();
            }
            relay.cancel(id).map(|_| json!({"ok":true,"id":id}))
        }
        ("PUT", ["settings"]) => {
            let body = match json_body(request) {
                Ok(body) => body,
                Err(error) => return error,
            };
            if !body["revision"].as_str().is_some_and(|revision| {
                revision.len() == 64 && revision.bytes().all(|b| b.is_ascii_hexdigit())
            }) || !body["settings"].is_object()
            {
                return bad_request();
            }
            match storage::settings(&relay.home, &body) {
                Ok(_) => settings_view(relay),
                Err(detail)
                    if detail.contains("conflict")
                        || detail.contains("busy")
                        || detail.contains("lock unavailable") =>
                {
                    Err(detail)
                }
                Err(_) => {
                    return error(
                        400,
                        "invalid-settings",
                        "检查顺序及模型格式。每组模型填写 1 至 20 个有效标识。",
                    )
                }
            }
        }
        ("POST", ["probe"]) => {
            let body = match json_body(request) {
                Ok(body) => body,
                Err(error) => return error,
            };
            let Some(adapter) = body["adapter"].as_str().filter(|id| valid_id(id, 64, true)) else {
                return bad_request();
            };
            match relay.probe(adapter) {
                Ok(result) => Ok(
                    json!({"adapter":adapter,"ok":result["ok"],"errorKind":result["errorKind"],"at":result["at"],"latencyMs":result["latencyMs"]}),
                ),
                Err(detail) if detail.to_lowercase().contains("busy") => {
                    return error(
                        409,
                        "probe-busy",
                        "当前主控已有委派或试跑在运行。可查看现有状态和运行详情。",
                    )
                }
                Err(detail) => Err(detail),
            }
        }
        ("POST", ["rewards", action @ ("confirm" | "clear" | "open")]) => {
            let body = match json_body(request) {
                Ok(body) => body,
                Err(error) => return error,
            };
            let Some(platform) = body["platform"]
                .as_str()
                .filter(|platform| ["workbuddy", "trae", "qoder"].contains(platform))
            else {
                return error(400, "invalid-reward", "不支持的官方领取平台。");
            };
            rewards::change(&rewards::path(), platform, action).map(|value| {
                if *action == "open" {
                    json!({"opened":true,"platform":platform})
                } else {
                    value["rewards"].clone()
                }
            })
        }
        ("POST", ["rewards", "reminder"]) => {
            let body = match json_body(request) {
                Ok(body) => body,
                Err(error) => return error,
            };
            if rewards::normalize_reminder(&body["settings"]).is_err() {
                return error(400, "invalid-reminder", "提醒时间或平台设置无效。");
            }
            let cli = match env::current_exe() {
                Ok(cli) => cli,
                Err(_) => return unavailable(),
            };
            match rewards::configure_reminder(&rewards::path(), &body["settings"], &cli) {
                Ok(settings) => Ok(settings),
                Err(_) => return error(500, "reminder-failed", "Windows 提醒任务未能更新。"),
            }
        }
        _ => return not_found(),
    };
    match result {
        Ok(value) => response(200, value),
        Err(detail) => operation_error(&detail),
    }
}

fn dispatch(relay: &Relay, request: Request, address: &str, origin: &str, token: &str) -> Response {
    if let Err(error) = check_origin(&request, address, origin, token) {
        return error;
    }
    if request.method == "GET" {
        if let Some((content_type, body)) = asset(&request.path) {
            return Response {
                status: 200,
                content_type,
                body: body.to_vec(),
            };
        }
    }
    if request.path == "/api/registry" || request.path.starts_with("/api/registry/") {
        return registry_route(&request);
    }
    if request.path == "/api/hosts" && request.method == "GET" {
        return match hosts(relay) {
            Ok(hosts) => response(
                200,
                json!({"hosts":hosts.iter().map(Host::view).collect::<Vec<_>>()}),
            ),
            Err(_) => unavailable(),
        };
    }
    let parts: Vec<_> = request.path.split('/').collect();
    if let ["", "api", "hosts", id, rest @ ..] = parts.as_slice() {
        if !valid_id(id, 64, true) {
            return not_found();
        }
        let hosts = match hosts(relay) {
            Ok(hosts) => hosts,
            Err(_) => return unavailable(),
        };
        let Some(host) = hosts.iter().find(|host| host.id == *id) else {
            return not_found();
        };
        return host_route(&host.relay(), &request, rest);
    }
    not_found()
}

fn random_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    #[cfg(windows)]
    {
        #[link(name = "bcrypt")]
        extern "system" {
            fn BCryptGenRandom(
                algorithm: *mut std::ffi::c_void,
                buffer: *mut u8,
                length: u32,
                flags: u32,
            ) -> i32;
        }
        // BCRYPT_USE_SYSTEM_PREFERRED_RNG uses the Windows CSPRNG with no handle.
        let status = unsafe {
            BCryptGenRandom(
                std::ptr::null_mut(),
                bytes.as_mut_ptr(),
                bytes.len() as u32,
                2,
            )
        };
        if status < 0 {
            return Err("Windows random generator unavailable".into());
        }
    }
    #[cfg(not(windows))]
    std::fs::File::open("/dev/urandom")
        .and_then(|mut file| file.read_exact(&mut bytes))
        .map_err(|_| "Secure random generator unavailable")?;
    Ok(bytes
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<Vec<_>>()
        .join(""))
}

fn open_browser(url: &str) -> io::Result<()> {
    #[cfg(windows)]
    let mut command = Command::new(
        PathBuf::from(
            env::var_os("SystemRoot")
                .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "SystemRoot"))?,
        )
        .join("explorer.exe"),
    );
    #[cfg(target_os = "macos")]
    let mut command = Command::new("open");
    #[cfg(all(not(windows), not(target_os = "macos")))]
    let mut command = Command::new("xdg-open");
    command
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    Ok(())
}

fn connection(mut stream: TcpStream, relay: &Relay, address: &str, origin: &str, token: &str) {
    if !stream.peer_addr().is_ok_and(|peer| peer.ip().is_loopback()) {
        return;
    }
    if stream.set_read_timeout(Some(REQUEST_TIMEOUT)).is_err()
        || stream.set_write_timeout(Some(REQUEST_TIMEOUT)).is_err()
    {
        return;
    }
    let result = {
        let mut reader = BufReader::new(&mut stream);
        request(&mut reader)
    };
    let reply = match result {
        Ok(request) => dispatch(relay, request, address, origin, token),
        Err(reply) => reply,
    };
    let _ = reply.write(&mut stream);
}

/// Serve the authenticated legacy browser console on IPv4 loopback until the
/// controller process is interrupted. A fresh CSPRNG token is scoped to this listener.
pub fn launch(relay: &Relay, port: u16, open: bool) -> Result<(), String> {
    let listener =
        TcpListener::bind((Ipv4Addr::LOCALHOST, port)).map_err(|error| error.to_string())?;
    let address = format!(
        "127.0.0.1:{}",
        listener
            .local_addr()
            .map_err(|error| error.to_string())?
            .port()
    );
    let origin = format!("http://{address}");
    let token = random_token()?;
    let url = format!("{origin}/#token={token}");
    println!("Agent Bridge 本机控制台\n{url}\n按 Ctrl+C 停止服务。");
    if open && open_browser(&url).is_err() {
        eprintln!("无法自动打开浏览器，请使用上方链接。");
    }
    let state = Arc::new((
        Relay {
            home: relay.home.clone(),
            host: relay.host.clone(),
        },
        address,
        origin,
        token,
    ));
    for client in listener.incoming() {
        let mut client = client.map_err(|error| error.to_string())?;
        if Arc::strong_count(&state) > MAX_CONNECTIONS {
            let _ = client.set_write_timeout(Some(Duration::from_secs(1)));
            let _ = error(503, "busy", "本机控制台连接过多，请稍后再试。").write(&mut client);
            continue;
        }
        let state = Arc::clone(&state);
        thread::spawn(move || connection(client, &state.0, &state.1, &state.2, &state.3));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    const ADDRESS: &str = "127.0.0.1:43210";
    const ORIGIN: &str = "http://127.0.0.1:43210";
    const TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    fn parse(raw: &str) -> Result<Request, Response> {
        request(&mut io::Cursor::new(raw.as_bytes()))
    }

    #[test]
    fn validates_host_origin_bearer_and_fetch_site() {
        let raw=format!("GET /api/hosts HTTP/1.1\r\nHost: {ADDRESS}\r\nAuthorization: Bearer {TOKEN}\r\nSec-Fetch-Site: same-origin\r\n\r\n");
        let valid = parse(&raw).unwrap();
        assert!(check_origin(&valid, ADDRESS, ORIGIN, TOKEN).is_ok());
        let foreign = parse(&raw.replace(ADDRESS, "evil.example")).unwrap();
        assert_eq!(
            check_origin(&foreign, ADDRESS, ORIGIN, TOKEN)
                .unwrap_err()
                .status,
            403
        );
        let cross = parse(&raw.replace("same-origin", "cross-site")).unwrap();
        assert_eq!(
            check_origin(&cross, ADDRESS, ORIGIN, TOKEN)
                .unwrap_err()
                .status,
            403
        );
        let invalid = parse(&raw.replace(TOKEN, &"f".repeat(64))).unwrap();
        assert_eq!(
            check_origin(&invalid, ADDRESS, ORIGIN, TOKEN)
                .unwrap_err()
                .status,
            401
        );
        let no_origin=parse(&format!("POST /api/registry/enabled HTTP/1.1\r\nHost: {ADDRESS}\r\nAuthorization: Bearer {TOKEN}\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{{}}")).unwrap();
        assert_eq!(
            check_origin(&no_origin, ADDRESS, ORIGIN, TOKEN)
                .unwrap_err()
                .status,
            403
        );
        let with_origin=parse(&format!("POST /api/registry/enabled HTTP/1.1\r\nHost: {ADDRESS}\r\nOrigin: {ORIGIN}\r\nAuthorization: Bearer {TOKEN}\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{{}}")).unwrap();
        assert!(check_origin(&with_origin, ADDRESS, ORIGIN, TOKEN).is_ok());
    }

    #[test]
    fn rejects_ambiguous_paths_headers_and_oversized_bodies() {
        for target in [
            "http://evil/",
            "//evil/",
            "/api/%2fhosts",
            "/../api/hosts",
            "/api\\hosts",
        ] {
            assert!(parse(&format!("GET {target} HTTP/1.1\r\nHost: {ADDRESS}\r\n\r\n")).is_err());
        }
        assert!(parse(&format!(
            "GET / HTTP/1.1\r\nHost: {ADDRESS}\r\nHost: evil\r\n\r\n"
        ))
        .is_err());
        assert!(parse(&format!(
            "POST /api/hosts HTTP/1.1\r\nHost: {ADDRESS}\r\nTransfer-Encoding: chunked\r\n\r\n"
        ))
        .is_err());
        assert_eq!(
            parse(&format!(
                "POST /api/hosts HTTP/1.1\r\nHost: {ADDRESS}\r\nContent-Length: {}\r\n\r\n",
                MAX_BODY + 1
            ))
            .unwrap_err()
            .status,
            413
        );
        assert!(asset("/").is_some());
        assert!(asset("/assets/tabler.min.css").is_some());
        assert!(asset("/assets/../../config.json").is_none());
    }

    #[test]
    fn assets_do_not_include_api_data_and_session_tokens_are_random() {
        let token = random_token().unwrap();
        assert_eq!(token.len(), 64);
        assert_ne!(token, random_token().unwrap());
        let request = parse(&format!("GET / HTTP/1.1\r\nHost: {ADDRESS}\r\n\r\n")).unwrap();
        assert!(check_origin(&request, ADDRESS, ORIGIN, &token).is_ok());
        let mut response = Vec::new();
        error(403, "invalid-origin", "此请求不来自本机控制台。")
            .write(&mut response)
            .unwrap();
        let response = String::from_utf8(response).unwrap();
        assert!(response.contains("Content-Security-Policy:"));
        assert!(response.contains("Cache-Control: no-store"));
    }
}
