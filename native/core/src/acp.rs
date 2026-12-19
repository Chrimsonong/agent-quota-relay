use regex::Regex;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    io::{BufRead, Read, Write},
    path::{Component, Path, PathBuf},
    sync::OnceLock,
    time::Duration,
};

const LINE_LIMIT: usize = 1024 * 1024;

fn canonical_existing_ancestor(target: &Path) -> Result<PathBuf, String> {
    let mut current = target;
    let mut suffix = Vec::new();
    loop {
        match current.canonicalize() {
            Ok(mut real) => {
                for component in suffix.iter().rev() {
                    real.push(component);
                }
                return Ok(real);
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let name = current.file_name().ok_or("unresolved-path")?;
                suffix.push(name.to_owned());
                current = current.parent().ok_or("unresolved-path")?;
            }
            Err(_) => return Err("unresolved-path".into()),
        }
    }
}

fn inside(root: &Path, candidate: &Path) -> bool {
    if cfg!(windows) {
        let mut candidate = candidate.components();
        root.components().all(|component| {
            candidate.next().is_some_and(|other| {
                component.as_os_str().to_string_lossy().to_lowercase()
                    == other.as_os_str().to_string_lossy().to_lowercase()
            })
        })
    } else {
        candidate.starts_with(root)
    }
}

fn decode_file_url(raw: &str) -> Result<String, String> {
    let path = raw.get(5..).ok_or("invalid-path")?;
    // Only local file URLs with an empty authority are supported.
    let path = path.strip_prefix("//").unwrap_or(path);
    if !path.starts_with('/') || path.contains(['?', '#']) {
        return Err("nonlocal-path".into());
    }
    let mut bytes = path.bytes();
    let mut decoded = Vec::new();
    while let Some(byte) = bytes.next() {
        if byte == b'%' {
            let digits = [
                bytes.next().ok_or("invalid-path")?,
                bytes.next().ok_or("invalid-path")?,
            ];
            let hex = std::str::from_utf8(&digits).map_err(|_| "invalid-path")?;
            decoded.push(u8::from_str_radix(hex, 16).map_err(|_| "invalid-path")?);
        } else {
            decoded.push(byte);
        }
    }
    let mut decoded = String::from_utf8(decoded).map_err(|_| "invalid-path")?;
    if cfg!(windows) && decoded.as_bytes().get(2) == Some(&b':') {
        decoded.remove(0);
    }
    Ok(decoded)
}

fn candidate(raw: &str, workspace: &Path) -> Result<PathBuf, String> {
    let decoded;
    let raw = if raw
        .get(..5)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("file:"))
    {
        decoded = decode_file_url(raw)?;
        decoded.as_str()
    } else {
        raw
    };
    if raw.is_empty() || raw.trim() != raw || raw.chars().any(|ch| ch.is_ascii_control()) {
        return Err("invalid-path".into());
    }
    if raw.contains(['?', '*'])
        || raw.starts_with(['~', '$', '%'])
        || raw.starts_with(r"\\")
        || raw.starts_with("//")
    {
        return Err("ambiguous-path".into());
    }
    let path = Path::new(raw);
    if raw.as_bytes().get(1) == Some(&b':') && (!cfg!(windows) || !path.is_absolute()) {
        return Err("ambiguous-drive-path".into());
    }
    if cfg!(windows) && raw.get(2..).is_some_and(|tail| tail.contains(':')) {
        return Err("ambiguous-path".into());
    }
    if path.has_root() && !path.is_absolute() {
        return Err("ambiguous-path".into());
    }
    // Do not permit lexical '..' to bypass an existing symlink/reparse point.
    // Paths without traversal can safely resolve existing ancestors for edits.
    let absolute = if path.is_absolute() {
        path.to_owned()
    } else {
        workspace.join(path)
    };
    if absolute
        .components()
        .any(|component| component == Component::ParentDir)
    {
        absolute
            .canonicalize()
            .map_err(|_| "unresolved-path".into())
    } else {
        canonical_existing_ancestor(&absolute)
    }
}

fn permitted_roots(request: &Value, workspace: &Path) -> Result<Vec<PathBuf>, String> {
    let roots = request
        .get("readRoots")
        .or_else(|| request.get("read_roots"));
    let Some(roots) = roots.filter(|roots| !roots.is_null()) else {
        return Ok(Vec::new());
    };
    let roots = roots
        .as_array()
        .filter(|roots| roots.len() <= 16)
        .ok_or("readRoots must be an array of up to 16 absolute paths")?;
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .and_then(|home| PathBuf::from(home).canonicalize().ok());
    let mut result = Vec::new();
    for root in roots {
        let raw = root.as_str().ok_or("read root must be a path")?;
        if raw.encode_utf16().count() > 2048 || !Path::new(raw).is_absolute() {
            return Err("read root must be an absolute local path".into());
        }
        let resolved = candidate(raw, workspace)?;
        if resolved.parent().is_none()
            || !resolved.exists()
            || home
                .as_ref()
                .is_some_and(|home| inside(home, &resolved) && inside(&resolved, home))
        {
            return Err("read root is missing or unbounded".into());
        }
        if !resolved.is_file() && !resolved.is_dir() {
            return Err("read root must be a file or directory".into());
        }
        result.push(resolved);
    }
    Ok(result)
}

fn collect_paths<'a>(value: &'a Value, output: &mut Vec<&'a str>, list: bool) {
    if let Some(text) = value.as_str() {
        if list {
            output.push(text);
        }
    } else if let Some(items) = value.as_array() {
        for item in items {
            collect_paths(item, output, list);
        }
    } else if let Some(fields) = value.as_object() {
        for (key, child) in fields {
            let key = key.to_ascii_lowercase();
            let path_key = matches!(
                key.as_str(),
                "path"
                    | "filepath"
                    | "file_path"
                    | "cwd"
                    | "workdir"
                    | "directory"
                    | "oldpath"
                    | "newpath"
                    | "source"
                    | "destination"
                    | "target"
                    | "targetpath"
                    | "target_path"
            );
            let list_key = matches!(
                key.as_str(),
                "paths" | "files" | "directories" | "resources"
            );
            collect_paths(child, output, path_key || list_key);
        }
    }
}

fn selected_option<'a>(params: &'a Value, kind: &str) -> Option<&'a str> {
    let mut options = params["options"]
        .as_array()?
        .iter()
        .filter(|option| option["kind"] == kind)
        .filter_map(|option| option["optionId"].as_str().filter(|id| !id.is_empty()));
    let selected = options.next()?;
    if options.next().is_some() {
        return None;
    }
    Some(selected)
}

struct Gate {
    workspace: PathBuf,
    roots: Vec<PathBuf>,
    read_only: bool,
    no_push: bool,
    allow_permissions: bool,
}

impl Gate {
    fn decide(&self, params: &Value, session: Option<&str>) -> Result<(), &'static str> {
        if !self.allow_permissions {
            return Err("permissions-disabled");
        }
        if session.is_none() || params["sessionId"].as_str() != session {
            return Err("wrong-session");
        }
        let call = params
            .get("toolCall")
            .filter(|tool| tool.is_object())
            .or_else(|| {
                (params["subject"]["type"] == "tool_call")
                    .then_some(&params["subject"]["toolCall"])
                    .filter(|tool| tool.is_object())
            })
            .ok_or("missing-tool-call")?;
        let kind = call["kind"].as_str().unwrap_or("").to_ascii_lowercase();
        let read = matches!(
            kind.as_str(),
            "read" | "search" | "grep" | "glob" | "list" | "find"
        );
        let edit = matches!(
            kind.as_str(),
            "edit" | "write" | "create" | "delete" | "move" | "rename" | "patch" | "apply_patch"
        );
        let execute = matches!(
            kind.as_str(),
            "execute" | "terminal" | "shell" | "bash" | "command" | "run"
        );
        if !(read || edit || execute) {
            return Err("unknown-tool");
        }
        if self.read_only && !read {
            return Err("read-only");
        }
        if selected_option(params, "allow_once").is_none() {
            return Err("ambiguous-allow-options");
        }
        let mut paths = Vec::new();
        collect_paths(call, &mut paths, false);
        if paths.is_empty() {
            return Err("path-unknown");
        }
        if execute {
            let mut dirs = Vec::new();
            let mut commands = Vec::new();
            for key in ["input", "rawInput", "arguments"] {
                let input = &call[key];
                for field in ["cwd", "workdir", "directory"] {
                    if let Some(dir) = input[field].as_str() {
                        dirs.push(dir);
                    }
                }
                for field in ["command", "cmd"] {
                    if let Some(command) = input[field].as_str() {
                        commands.push(command);
                    }
                }
            }
            if dirs.is_empty() || dirs.iter().any(|dir| *dir != dirs[0]) {
                return Err("terminal-directory-unknown-or-ambiguous");
            }
            if commands.len() != 1 || commands[0].trim().is_empty() {
                return Err("terminal-command-unknown-or-ambiguous");
            }
            static PUSH: OnceLock<Regex> = OnceLock::new();
            let push = PUSH.get_or_init(|| Regex::new(r"(?i)\bgit\s+(?:[^\r\n;&|]*\s+)?push\b|\bgh\s+(?:repo\s+sync|release\s+create)\b").unwrap());
            if self.no_push && push.is_match(commands[0]) {
                return Err("push-disallowed");
            }
        }
        for path in paths {
            let checked = candidate(path, &self.workspace).map_err(|_| "invalid-path")?;
            if inside(&self.workspace, &checked) {
                continue;
            }
            if !read
                || !self.roots.iter().any(|root| {
                    if root.is_dir() {
                        inside(root, &checked)
                    } else {
                        inside(root, &checked) && inside(&checked, root)
                    }
                })
            {
                return Err("outside-workspace");
            }
        }
        Ok(())
    }
}

#[derive(Debug)]
enum Failure {
    Protocol(String),
    Remote(Value),
}

impl Failure {
    fn message(&self) -> String {
        match self {
            Self::Protocol(message) => message.clone(),
            Self::Remote(error) => error["message"]
                .as_str()
                .unwrap_or("ACP request failed")
                .to_owned(),
        }
    }
    fn kind(&self) -> &'static str {
        let text = match self {
            Self::Protocol(message) => message.to_lowercase(),
            Self::Remote(error) => error.to_string().to_lowercase(),
        };
        if [
            "auth",
            "unauthorized",
            "unauthorised",
            "not logged in",
            "login required",
            "401",
            "403",
        ]
        .iter()
        .any(|part| text.contains(part))
        {
            return "auth";
        }
        if [
            "quota",
            "rate limit",
            "rate-limit",
            "usage limit",
            "429",
            "402",
            "payment required",
            "credits exhausted",
        ]
        .iter()
        .any(|part| text.contains(part))
        {
            return "quota";
        }
        if text.contains("timeout") || text.contains("timed out") {
            return "timeout";
        }
        "task"
    }
}

impl From<String> for Failure {
    fn from(message: String) -> Self {
        Self::Protocol(message)
    }
}

impl From<&str> for Failure {
    fn from(message: &str) -> Self {
        Self::Protocol(message.to_owned())
    }
}

struct Protocol<I, O> {
    input: I,
    output: O,
    total: usize,
    max_output: usize,
    next_id: u64,
    session: Option<String>,
    gate: Gate,
    meta: Value,
    messages: Vec<(String, String)>,
    tools: BTreeMap<String, String>,
    cost: Value,
    denials: Vec<Value>,
    prompting: bool,
}

fn initial_meta() -> Value {
    json!({"transport":"acp","protocolVersion":null,"agentInfo":null,"stopReason":null,
        "toolCalls":{"total":0,"completed":0,"failed":0},"plan":{"total":0,"completed":0},
        "permissions":{"total":0,"allowed":0,"rejected":0,"cancelled":0},"unknownUpdates":0,
        "outputTruncated":false,"contextUsed":null,"contextSize":null,"currentMode":null})
}

fn number(value: &Value) -> f64 {
    value
        .as_f64()
        .or_else(|| value.as_str()?.trim().parse().ok())
        .filter(|n: &f64| n.is_finite())
        .unwrap_or(0.0)
}

fn increment(value: &mut Value) {
    *value = json!(value.as_u64().unwrap_or(0) + 1);
}

fn content_text(value: &Value) -> String {
    if let Some(text) = value.as_str() {
        return text.to_owned();
    }
    if let Some(text) = value["text"].as_str() {
        return text.to_owned();
    }
    value.as_array().map_or_else(String::new, |items| {
        items.iter().map(content_text).collect::<Vec<_>>().join("")
    })
}

impl<I: BufRead, O: Write> Protocol<I, O> {
    fn send(&mut self, message: Value) -> Result<(), Failure> {
        serde_json::to_writer(&mut self.output, &message)
            .map_err(|_| "Could not write ACP message")?;
        self.output
            .write_all(b"\n")
            .and_then(|_| self.output.flush())
            .map_err(|_| Failure::from("ACP stdin closed"))
    }

    fn read(&mut self) -> Result<Value, Failure> {
        loop {
            let remaining = self.max_output.saturating_sub(self.total);
            let limit = remaining.min(LINE_LIMIT) + 1;
            let mut bytes = Vec::new();
            let count = (&mut self.input)
                .take(limit as u64)
                .read_until(b'\n', &mut bytes)
                .map_err(|_| "ACP could not read protocol stream")?;
            if count == 0 {
                return Err("ACP process exited before the request completed".into());
            }
            self.total = self.total.saturating_add(count);
            if self.total > self.max_output || count > LINE_LIMIT {
                self.meta["outputTruncated"] = json!(true);
                return Err("ACP protocol output exceeded the configured limit".into());
            }
            if bytes.last() != Some(&b'\n') {
                return Err("ACP returned an incomplete protocol line".into());
            }
            if bytes.iter().all(|byte| byte.is_ascii_whitespace()) {
                continue;
            }
            let value: Value =
                serde_json::from_slice(&bytes).map_err(|_| "ACP returned malformed JSON")?;
            if !value.is_object() || value["jsonrpc"] != "2.0" {
                return Err("ACP returned an invalid JSON-RPC envelope".into());
            }
            return Ok(value);
        }
    }

    fn request(&mut self, method: &str, params: Value) -> Result<Value, Failure> {
        let id = self.next_id;
        self.next_id += 1;
        self.send(json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))?;
        loop {
            let message = self.read()?;
            let response = message.get("result").is_some() || message.get("error").is_some();
            if response {
                if message["id"].as_u64() != Some(id)
                    || message.get("method").is_some()
                    || (message.get("result").is_some() && message.get("error").is_some())
                {
                    return Err("ACP returned an unexpected response".into());
                }
                if let Some(error) = message.get("error") {
                    return Err(Failure::Remote(error.clone()));
                }
                return Ok(message["result"].clone());
            }
            let method_name = message["method"]
                .as_str()
                .ok_or("ACP returned an unsupported JSON-RPC message")?;
            if let Some(request_id) = message.get("id") {
                if !request_id.is_string() && !request_id.is_number() {
                    return Err("Invalid ACP request id".into());
                }
                if method_name == "session/request_permission" {
                    let params = &message["params"];
                    increment(&mut self.meta["permissions"]["total"]);
                    let permission = if self.prompting {
                        self.gate.decide(params, self.session.as_deref())
                    } else {
                        Err("not-prompting")
                    };
                    let (option, decision) = if permission.is_ok() {
                        (selected_option(params, "allow_once"), "allowed")
                    } else if let Some(option) = selected_option(params, "reject_once") {
                        (Some(option), "rejected")
                    } else {
                        (None, "cancelled")
                    };
                    increment(&mut self.meta["permissions"][decision]);
                    if let Err(reason) = permission {
                        self.denials.push(json!({"tool":"acp","path":null,"reason":reason,"reasonType":"permission-rejected"}));
                    }
                    let outcome = option.map_or(
                        json!({"outcome":"cancelled"}),
                        |option| json!({"outcome":"selected","optionId":option}),
                    );
                    self.send(
                        json!({"jsonrpc":"2.0","id":request_id,"result":{"outcome":outcome}}),
                    )?;
                    if !self.gate.allow_permissions {
                        return Err("ACP requested a permission while tool use was disabled".into());
                    }
                    if permission == Err("wrong-session") || permission == Err("not-prompting") {
                        return Err("ACP requested permission for an unexpected session".into());
                    }
                } else {
                    self.send(json!({"jsonrpc":"2.0","id":request_id,"error":{"code":-32601,"message":"Method not supported by this ACP client."}}))?;
                }
            } else if method_name == "session/update" {
                self.update(&message["params"])?;
            }
        }
    }

    fn update(&mut self, params: &Value) -> Result<(), Failure> {
        if self.session.is_none() || params["sessionId"].as_str() != self.session.as_deref() {
            return Err("ACP returned an update for an unexpected session".into());
        }
        let update = &params["update"];
        let kind = update["sessionUpdate"]
            .as_str()
            .ok_or("ACP returned an invalid session update")?;
        match kind {
            "agent_message_chunk" => {
                let text = content_text(&update["content"]);
                let id = update["messageId"].as_str().unwrap_or("__default__");
                if let Some((_, message)) = self.messages.iter_mut().find(|(key, _)| key == id) {
                    message.push_str(&text);
                } else {
                    self.messages.push((id.to_owned(), text));
                }
            }
            "tool_call" | "tool_call_update" => {
                if let Some(id) = update["toolCallId"].as_str() {
                    if let Some(status) = update["status"].as_str() {
                        self.tools.insert(id.to_owned(), status.to_owned());
                    } else {
                        self.tools.entry(id.to_owned()).or_default();
                    }
                }
                self.meta["toolCalls"] = json!({"total":self.tools.len(),
                    "completed":self.tools.values().filter(|status| *status == "completed").count(),
                    "failed":self.tools.values().filter(|status| *status == "failed").count()});
            }
            "plan" => {
                let entries = update["entries"]
                    .as_array()
                    .map(Vec::as_slice)
                    .unwrap_or(&[]);
                self.meta["plan"] = json!({"total":entries.len(),"completed":entries.iter().filter(|entry| entry["status"] == "completed").count()});
            }
            "usage_update" => {
                self.meta["contextUsed"] = json!(number(&update["used"]));
                self.meta["contextSize"] = json!(number(&update["size"]));
                let cost = &update["cost"];
                if cost.is_object() {
                    if let Some(amount) = cost["amount"]
                        .as_f64()
                        .or_else(|| cost["amount"].as_str()?.parse().ok())
                        .filter(|n: &f64| n.is_finite())
                    {
                        let currency = cost["currency"].as_str().map(str::to_uppercase);
                        self.cost = json!({"usd":(currency.as_deref() == Some("USD")).then_some(amount),"unit":"usd","amount":amount,"currency":currency});
                    }
                }
            }
            "current_mode_update" => {
                self.meta["currentMode"] = update
                    .get("modeId")
                    .or_else(|| update.get("mode"))
                    .cloned()
                    .unwrap_or(Value::Null);
            }
            _ => increment(&mut self.meta["unknownUpdates"]),
        }
        Ok(())
    }

    fn option(
        &mut self,
        config_id: &str,
        value: &str,
        startup_retry: bool,
    ) -> Result<Value, Failure> {
        let session = self.session.clone().ok_or("No active ACP session")?;
        let delays = [0, 250, 750];
        let count = if startup_retry { delays.len() } else { 1 };
        let mut last_error = None;
        for delay in delays.iter().take(count) {
            if *delay != 0 {
                std::thread::sleep(Duration::from_millis(*delay));
            }
            match self.request(
                "session/set_config_option",
                json!({"sessionId":session,"configId":config_id,"value":value}),
            ) {
                Ok(reply) => {
                    let options = &reply["configOptions"];
                    if option(options, config_id).and_then(|option| option["currentValue"].as_str())
                        != Some(value)
                    {
                        return Err(format!(
                            "ACP did not select the requested {config_id}: {value}"
                        )
                        .into());
                    }
                    return Ok(options.clone());
                }
                Err(Failure::Remote(error))
                    if startup_retry
                        && error["code"] == -32602
                        && error.to_string().to_lowercase().contains("model not found") =>
                {
                    last_error = Some(Failure::Remote(error));
                }
                Err(error) => return Err(error),
            }
        }
        Err(last_error.unwrap_or_else(|| "ACP option selection failed".into()))
    }
}

fn option<'a>(options: &'a Value, id: &str) -> Option<&'a Value> {
    options
        .as_array()?
        .iter()
        .find(|option| option["id"] == id || option["configId"] == id)
}

fn option_values(option: &Value) -> Vec<&str> {
    option["values"]
        .as_array()
        .or_else(|| option["options"].as_array())
        .map_or_else(Vec::new, |values| {
            values
                .iter()
                .filter_map(|value| value.as_str().or_else(|| value["value"].as_str()))
                .collect()
        })
}

fn select_model<'a>(
    options: &Value,
    model: &'a str,
    model_id: &str,
    effort_id: Option<&str>,
) -> Result<(&'a str, Option<&'a str>), Failure> {
    let option = option(options, model_id)
        .ok_or_else(|| format!("ACP did not expose a {model_id} configuration option"))?;
    let model = model.trim();
    if let Some((base, effort)) = model
        .rsplit_once('#')
        .filter(|(base, _)| !base.is_empty() && effort_id.is_some())
    {
        let (base, effort) = (base.trim(), effort.trim());
        if base.is_empty() || effort.is_empty() {
            return Err("Invalid model identifier".into());
        }
        return Ok((base, Some(effort)));
    }
    let available = option_values(option);
    if !available.contains(&model) && effort_id.is_some() {
        if let Some((base, effort)) = model.rsplit_once('/') {
            if !effort.is_empty() && available.contains(&base) {
                return Ok((base, Some(effort)));
            }
        }
    }
    Ok((model, None))
}

fn execute<I: BufRead, O: Write>(
    protocol: &mut Protocol<I, O>,
    cfg: &Value,
    id: &str,
    model: &str,
    cwd: &str,
    prompt: &str,
) -> Result<Value, Failure> {
    let acp = &cfg["adapters"][id]["acp"];
    let initialized = protocol.request(
        "initialize",
        json!({"protocolVersion":1,"clientCapabilities":{},
        "clientInfo":{"name":"agent-quota-relay","version":"0.5.2","title":"Agent Quota Relay"}}),
    )?;
    if initialized["protocolVersion"] != 1 {
        return Err("Unsupported ACP protocol version".into());
    }
    protocol.meta["protocolVersion"] = json!(1);
    protocol.meta["agentInfo"] = initialized["agentInfo"].clone();
    let created = protocol.request("session/new", json!({"cwd":cwd,"mcpServers":[]}))?;
    let session = created["sessionId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or("ACP session/new did not return a sessionId")?
        .to_owned();
    protocol.session = Some(session.clone());
    let mut options = created["configOptions"].clone();
    let model_id = acp["modelOptionId"].as_str().unwrap_or("model");
    let effort_id = acp["effortOptionId"].as_str();
    if !model.is_empty() {
        let (selected, effort) = select_model(&options, model, model_id, effort_id)?;
        options = protocol.option(model_id, selected, true)?;
        if let (Some(effort), Some(effort_id)) = (effort, effort_id) {
            if !option(&options, effort_id)
                .is_some_and(|option| option_values(option).contains(&effort))
            {
                return Err(
                    format!("ACP does not expose the requested model effort: {effort}").into(),
                );
            }
            options = protocol.option(effort_id, effort, false)?;
        }
    }
    if let (Some(mode_id), Some(mode)) = (acp["modeOptionId"].as_str(), acp["modeValue"].as_str()) {
        if option(&options, mode_id).is_none() {
            return Err(format!("ACP did not expose a {mode_id} configuration option").into());
        }
        protocol.option(mode_id, mode, false)?;
    }
    protocol.prompting = true;
    let completed = protocol.request(
        "session/prompt",
        json!({"sessionId":session,"prompt":[{"type":"text","text":prompt}]}),
    )?;
    protocol.prompting = false;
    protocol.meta["stopReason"] = completed["stopReason"].clone();
    if completed["stopReason"] != "end_turn" {
        return Err(format!(
            "ACP prompt ended with stopReason: {}",
            completed["stopReason"].as_str().unwrap_or("missing")
        )
        .into());
    }
    let usage = &completed["usage"];
    Ok(if usage.is_object() {
        json!({"inputTokens":number(&usage["inputTokens"]),
        "outputTokens":number(&usage["outputTokens"]),
        "reasoningTokens":number(usage.get("thoughtTokens").unwrap_or(&usage["reasoningTokens"])),
        "cacheReadTokens":number(usage.get("cachedReadTokens").unwrap_or(&usage["cacheReadTokens"])),
        "cacheWriteTokens":number(usage.get("cachedWriteTokens").unwrap_or(&usage["cacheWriteTokens"]))})
    } else {
        json!({})
    })
}

/// Drive a single ACP session over newline-delimited JSON-RPC. The caller owns
/// process lifecycle, stderr draining, deadline, and verification after exit.
pub fn session(
    cfg: &Value,
    id: &str,
    model: &str,
    request: &Value,
    prompt: &str,
    input: impl BufRead,
    output: impl Write,
) -> Result<Value, String> {
    let adapter = cfg["adapters"]
        .get(id)
        .filter(|adapter| adapter.is_object() && adapter["transport"] == "acp")
        .ok_or("Unknown ACP agent")?;
    let mode = request["mode"]
        .as_str()
        .filter(|mode| matches!(*mode, "read" | "write"))
        .ok_or("Invalid run mode")?;
    if adapter["enabled"] == false || adapter["capabilities"][mode] == false {
        return Err("ACP agent does not support the requested mode".into());
    }
    let cwd = request["cwd"]
        .as_str()
        .filter(|path| Path::new(path).is_absolute())
        .ok_or("cwd must be absolute")?;
    let workspace = Path::new(cwd)
        .canonicalize()
        .map_err(|_| "Cannot resolve workspace")?;
    if !workspace.is_dir() {
        return Err("Invalid workspace".into());
    }
    let roots = permitted_roots(request, &workspace)?;
    let gate = Gate {
        workspace,
        roots,
        read_only: mode == "read",
        no_push: cfg["policy"]["noPush"] != false,
        allow_permissions: request["allowPermissions"] != false,
    };
    let mut protocol = Protocol {
        input,
        output,
        total: 0,
        max_output: cfg["policy"]["maxOutputBytes"]
            .as_u64()
            .unwrap_or(8 * 1024 * 1024)
            .min(usize::MAX as u64) as usize,
        next_id: 1,
        session: None,
        gate,
        meta: initial_meta(),
        messages: Vec::new(),
        tools: BTreeMap::new(),
        cost: json!({"usd":null,"unit":"usd"}),
        denials: Vec::new(),
        prompting: false,
    };
    let outcome = execute(&mut protocol, cfg, id, model, cwd, prompt);
    let (usage, mut error) = match outcome {
        Ok(usage) => (usage, Value::Null),
        Err(error) => {
            if let Some(id) = protocol.session.clone() {
                let _ = protocol.send(
                    json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":id}}),
                );
            }
            (
                json!({}),
                json!({"kind":error.kind(),"message":error.message()}),
            )
        }
    };
    if !protocol.denials.is_empty() && error.is_null() {
        error = json!({"kind":"permission_denied","message":"ACP permission request was rejected"});
    }
    let text = protocol
        .messages
        .iter()
        .map(|(_, text)| text.as_str())
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_owned();
    protocol.meta["permissionDenials"] =
        json!({"count":protocol.denials.len(),"items":protocol.denials});
    Ok(
        json!({"adapter":id,"ok":error.is_null(),"text":text,"sessionId":protocol.session,
        "usage":usage,"cost":protocol.cost,"meta":protocol.meta,"error":error}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn config() -> Value {
        let mut cfg = crate::config::defaults();
        cfg["adapters"]["opencode"]["transport"] = json!("acp");
        cfg
    }

    fn lines(events: Vec<Value>) -> Vec<u8> {
        let mut text = events
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n");
        text.push('\n');
        text.into_bytes()
    }

    fn response(id: u64, result: Value) -> Value {
        json!({"jsonrpc":"2.0","id":id,"result":result})
    }

    fn update(update: Value) -> Value {
        json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":update}})
    }

    fn options(model: &str, effort: &str, mode: &str) -> Value {
        json!({"configOptions":[{"id":"model","currentValue":model,"options":[{"value":"provider/model"}]},
            {"id":"effort","currentValue":effort,"values":["low","high"]},
            {"id":"mode","currentValue":mode,"values":["daily","executor"]}]})
    }

    #[test]
    fn handshake_model_effort_mode_and_updates() {
        let cwd = std::env::temp_dir();
        let mut created = options("other", "low", "daily");
        created["sessionId"] = json!("s1");
        let transcript = lines(vec![
            response(1, json!({"protocolVersion":1})),
            response(2, created),
            response(3, options("provider/model", "low", "daily")),
            response(4, options("provider/model", "high", "daily")),
            response(5, options("provider/model", "high", "executor")),
            update(
                json!({"sessionUpdate":"agent_message_chunk","messageId":"m","content":{"text":"hel"}}),
            ),
            update(
                json!({"sessionUpdate":"agent_message_chunk","messageId":"m","content":{"text":"lo"}}),
            ),
            update(
                json!({"sessionUpdate":"usage_update","used":123,"size":1000,"cost":{"amount":0.02,"currency":"USD"}}),
            ),
            response(
                6,
                json!({"stopReason":"end_turn","usage":{"inputTokens":10,"outputTokens":5}}),
            ),
        ]);
        let mut output = Vec::new();
        let result = session(
            &config(),
            "opencode",
            "provider/model#high",
            &json!({"cwd":cwd,"mode":"write"}),
            "task",
            Cursor::new(transcript),
            &mut output,
        )
        .unwrap();
        assert_eq!(result["ok"], true);
        assert_eq!(result["text"], "hello");
        assert_eq!(result["sessionId"], "s1");
        assert_eq!(result["cost"]["usd"], 0.02);
        assert_eq!(result["meta"]["contextUsed"].as_f64(), Some(123.0));
        let sent: Vec<Value> = String::from_utf8(output)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(sent[2]["params"]["value"], "provider/model");
        assert_eq!(sent[3]["params"]["value"], "high");
        assert_eq!(sent[4]["params"]["value"], "executor");
        assert_eq!(sent[5]["method"], "session/prompt");
    }

    #[test]
    fn permission_gate_rejects_unknown_session_and_read_only_writes() {
        let workspace = std::env::temp_dir().canonicalize().unwrap();
        let gate = Gate {
            workspace,
            roots: Vec::new(),
            read_only: true,
            no_push: true,
            allow_permissions: true,
        };
        let mut request = json!({"sessionId":"s1","toolCall":{"kind":"read","rawInput":{"path":"inside.txt"}},
            "options":[{"kind":"allow_once","optionId":"once"},{"kind":"reject_once","optionId":"reject"}]});
        assert!(gate.decide(&request, Some("s1")).is_ok());
        assert_eq!(gate.decide(&request, Some("other")), Err("wrong-session"));
        request["toolCall"]["kind"] = json!("write");
        assert_eq!(gate.decide(&request, Some("s1")), Err("read-only"));
        request["toolCall"]["kind"] = json!("unknown");
        assert_eq!(gate.decide(&request, Some("s1")), Err("unknown-tool"));
        request["toolCall"]["kind"] = json!("read");
        request["options"] = json!([{"kind":"allow_always","optionId":"always"}]);
        assert_eq!(
            gate.decide(&request, Some("s1")),
            Err("ambiguous-allow-options")
        );
    }

    #[test]
    fn malformed_or_foreign_session_fails_closed() {
        let cwd = std::env::temp_dir();
        let mut cfg = config();
        cfg["adapters"]["opencode"]["acp"] = json!({});
        let transcript = lines(vec![
            response(1, json!({"protocolVersion":1})),
            response(2, json!({"sessionId":"s1"})),
            json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"wrong","update":{"sessionUpdate":"agent_message_chunk","content":"other"}}}),
        ]);
        let mut output = Vec::new();
        let result = session(
            &cfg,
            "opencode",
            "",
            &json!({"cwd":cwd,"mode":"write"}),
            "task",
            Cursor::new(transcript),
            &mut output,
        )
        .unwrap();
        assert_eq!(result["ok"], false);
        assert!(result["error"]["message"]
            .as_str()
            .unwrap()
            .contains("unexpected session"));
        assert!(String::from_utf8(output)
            .unwrap()
            .contains("session/cancel"));
        let result = session(
            &cfg,
            "opencode",
            "",
            &json!({"cwd":cwd,"mode":"write"}),
            "task",
            Cursor::new(b"{invalid}\n"),
            Vec::new(),
        )
        .unwrap();
        assert_eq!(result["ok"], false);
    }
}
