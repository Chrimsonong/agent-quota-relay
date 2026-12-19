use chrono::{DateTime, Duration, Local, NaiveDateTime, NaiveTime, SecondsFormat, TimeZone, Utc};
use regex::{Captures, Regex};
use serde_json::{json, Value};
use std::{
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
    sync::OnceLock,
};

pub struct Invocation {
    pub acp: Option<Value>,
    pub program: PathBuf,
    pub args: Vec<String>,
    pub stdin: Option<String>,
}

fn strings(items: &Value, field: &str) -> Result<Vec<String>, String> {
    items
        .as_array()
        .ok_or_else(|| format!("{field} must be an array"))?
        .iter()
        .map(|value| {
            value
                .as_str()
                .filter(|value| !value.contains('\0'))
                .map(str::to_owned)
                .ok_or_else(|| format!("Invalid {field}"))
        })
        .collect()
}

fn extend(args: &mut Vec<String>, items: &[&str]) {
    args.extend(items.iter().map(|item| (*item).to_owned()));
}

fn canonical(path: &Path) -> Result<PathBuf, String> {
    let canonical = path
        .canonicalize()
        .map_err(|_| "Read root is missing or unreadable")?;
    #[cfg(windows)]
    if let Some(text) = canonical.to_str() {
        if let Some(rest) = text.strip_prefix(r"\\?\") {
            if rest.starts_with("UNC\\") {
                return Err("UNC read roots are not supported".into());
            }
            return Ok(PathBuf::from(rest));
        }
    }
    Ok(canonical)
}

fn same_path(left: &Path, right: &Path) -> bool {
    if cfg!(windows) {
        left.to_string_lossy()
            .eq_ignore_ascii_case(&right.to_string_lossy())
    } else {
        left == right
    }
}

fn read_roots(request: &Value) -> Result<Vec<String>, String> {
    let Some(roots) = request
        .get("readRoots")
        .or_else(|| request.get("read_roots"))
    else {
        return Ok(Vec::new());
    };
    if roots.is_null() {
        return Ok(Vec::new());
    }
    let roots = strings(roots, "readRoots")?;
    if roots.len() > 16 {
        return Err("readRoots accepts at most 16 paths".into());
    }
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .and_then(|path| canonical(Path::new(&path)).ok());
    let mut result = Vec::<String>::new();
    for root in roots {
        let path = Path::new(&root);
        if root.trim() != root
            || root.encode_utf16().count() > 2048
            || root
                .chars()
                .any(|ch| ch.is_ascii_control() || ch == '?' || ch == '*')
            || root.starts_with(r"\\")
            || !path.is_absolute()
        {
            return Err("Each read root must be a valid absolute local directory".into());
        }
        let path = canonical(path)?;
        if path.parent().is_none() || home.as_ref().is_some_and(|home| same_path(home, &path)) {
            return Err("Drive roots and the user home directory cannot be read roots".into());
        }
        // CLI add-dir grants a directory, so a file-only authorization cannot
        // be translated without granting access to its siblings.
        if !path.is_dir() {
            return Err(
                "CLI readRoots requires directory authorization; use ACP for individual files"
                    .into(),
            );
        }
        let value = path
            .to_str()
            .ok_or("Read root is not valid UTF-8")?
            .to_owned();
        if !result
            .iter()
            .any(|existing| same_path(Path::new(existing), &path))
        {
            result.push(value);
        }
    }
    Ok(result)
}

fn template_args(template: &Value, values: &[(&str, &str)]) -> Result<Vec<String>, String> {
    static TEMPLATE: OnceLock<Regex> = OnceLock::new();
    let pattern = TEMPLATE.get_or_init(|| {
        Regex::new(r"\{\{(model|prompt|cwd|usageFile|mode|dir)\}\}").expect("template pattern")
    });
    strings(template, "CLI arguments").map(|args| {
        args.into_iter()
            .map(|arg| {
                pattern
                    .replace_all(&arg, |capture: &Captures| {
                        let key = &capture[1];
                        values
                            .iter()
                            .find(|(name, _)| *name == key)
                            .map(|(_, value)| (*value).to_owned())
                            .unwrap_or_else(|| {
                                if key == "mode" {
                                    "write".to_owned()
                                } else {
                                    String::new()
                                }
                            })
                    })
                    .into_owned()
            })
            .collect()
    })
}

fn build_arguments(
    cfg: &Value,
    id: &str,
    model: &str,
    request: &Value,
    prompt: &str,
    usage_file: &Path,
) -> Result<(Vec<String>, Option<String>), String> {
    let adapter = cfg["adapters"]
        .get(id)
        .filter(|value| value.is_object())
        .ok_or("Unknown agent")?;
    let mode = request
        .get("mode")
        .map_or(Some("write"), Value::as_str)
        .filter(|mode| matches!(*mode, "read" | "write"))
        .ok_or("mode must be read or write")?;
    let read = mode == "read";
    let cwd = request["cwd"]
        .as_str()
        .filter(|cwd| Path::new(cwd).is_absolute())
        .ok_or("cwd must be absolute")?;
    if adapter["enabled"] == false
        || (request["probe"] != true && adapter["capabilities"][mode] == false)
    {
        return Err(format!("{id} does not support requested mode"));
    }
    if adapter["transport"] == "acp" {
        return Err("ACP execution requires its dedicated transport".into());
    }
    if model.starts_with('-')
        || model.chars().any(|c| c.is_ascii_control())
        || prompt.contains('\0')
    {
        return Err("Invalid model or prompt".into());
    }
    let roots = read_roots(request)?;
    if !roots.is_empty() && !read {
        return Err("CLI write mode cannot grant additional read roots".into());
    }
    let mut args = Vec::new();
    if let Some(command) = adapter.get("command") {
        args.extend(strings(command, "command")?.into_iter().skip(1));
    }
    if !roots.is_empty() {
        match id {
            "qoder" | "copilot" => {
                for root in &roots {
                    extend(&mut args, &["--add-dir", root]);
                }
            }
            "codebuddy" => {
                args.push("--add-dir".to_owned());
                args.extend(roots.iter().cloned());
            }
            "opencode" | "trae" => return Err(format!("{id} cannot grant additional read roots")),
            _ => {
                let template = &adapter["cli"]["addDirArgs"];
                if !template.as_array().is_some_and(|args| {
                    args.iter()
                        .any(|arg| arg.as_str().is_some_and(|arg| arg.contains("{{dir}}")))
                }) {
                    return Err(format!("{id} cannot grant additional read roots"));
                }
                for root in &roots {
                    args.extend(template_args(template, &[("dir", root)])?);
                }
            }
        }
    }
    let root_list = if roots.is_empty() {
        "none".to_owned()
    } else {
        roots.join(", ")
    };
    let mut prepared = format!(
        "Workspace ({mode}): {cwd}\nRead-only roots: {root_list}\nOnly access the workspace and listed read-only roots. Never write to read-only roots.\nIf access is missing, report NEEDS_ACCESS: <absolute path>.\n"
    );
    if read {
        prepared.push_str("Read-only task: do not modify, create, or delete files.\n");
    }
    if cfg["policy"]["noPush"] != false {
        prepared.push_str("Do not push, publish, create releases, or rewrite Git history.\n");
    }
    prepared.push_str("\nTask:\n");
    // Preserve the prompt body verbatim, including embedded placeholder text.
    prepared.push_str(prompt);
    let usage = usage_file.to_str().ok_or("Invalid usage file path")?;
    let mut on_stdin = matches!(id, "qoder" | "codebuddy" | "trae");
    match id {
        "opencode" => {
            extend(
                &mut args,
                &[
                    "run",
                    "--agent",
                    "executor",
                    "--format",
                    "json",
                    "--archived",
                ],
            );
            if !read {
                args.push("--auto".to_owned());
            }
            if !model.is_empty() {
                extend(&mut args, &["--model", model]);
            }
            args.push(prepared.clone());
        }
        "qoder" => {
            let format = if request["version"] == "1.1.98" {
                "stream-json"
            } else {
                "json"
            };
            extend(
                &mut args,
                &[
                    "-p",
                    "--permission-mode",
                    if read { "default" } else { "auto" },
                    "-o",
                    format,
                    "-w",
                    cwd,
                ],
            );
            if !model.is_empty() {
                extend(&mut args, &["-m", model]);
            }
        }
        "codebuddy" => {
            extend(&mut args, &["-p", "--output-format", "json"]);
            if !read {
                args.push("-y".to_owned());
            }
            if !model.is_empty() {
                extend(&mut args, &["--model", model]);
            }
        }
        "copilot" => {
            if read {
                for tool in [
                    "view",
                    "glob",
                    "rg",
                    "shell(git diff:*)",
                    "shell(git status:*)",
                    "shell(git log:*)",
                ] {
                    extend(&mut args, &["--allow-tool", tool]);
                }
            } else {
                args.push("--allow-all-tools".to_owned());
            }
            for tool in [
                "shell(git push)",
                "shell(git push:*)",
                "shell(git push --force:*)",
                "shell(git remote add:*)",
                "shell(gh repo sync:*)",
            ] {
                extend(&mut args, &["--deny-tool", tool]);
            }
            if !read {
                if let Some(credits) =
                    number(&adapter["maxAiCredits"]).filter(|credits| *credits > 0.0)
                {
                    extend(
                        &mut args,
                        &["--max-ai-credits", &credits.round().max(30.0).to_string()],
                    );
                }
            }
            extend(&mut args, &["--output-format", "json"]);
            if !usage.is_empty() {
                extend(&mut args, &["--usage-output-file", usage]);
            }
            if !model.is_empty() {
                extend(&mut args, &["--model", model]);
            }
            extend(&mut args, &["-p", &prepared]);
        }
        "trae" => {
            extend(&mut args, &["exec", "-C", cwd, "--skip-git-repo-check"]);
            if read {
                extend(&mut args, &["-s", "read-only"]);
            } else {
                extend(&mut args, &["--permission-mode", "auto"]);
            }
            if !model.is_empty() {
                extend(&mut args, &["-m", model]);
            }
            extend(&mut args, &["--json", "-"]);
        }
        _ => {
            if adapter["cli"]["output"]["profile"] != "bridge-result-v1" {
                return Err("Custom CLI requires bridge-result-v1".into());
            }
            on_stdin = adapter["stdin"] == "prompt";
            let template = adapter["cli"].get("args").cloned().unwrap_or(json!([]));
            let has_prompt = template.as_array().is_some_and(|args| {
                args.iter()
                    .any(|arg| arg.as_str().is_some_and(|arg| arg.contains("{{prompt}}")))
            });
            if on_stdin == has_prompt {
                return Err("Custom CLI must provide exactly one prompt channel".into());
            }
            args.extend(template_args(
                &template,
                &[
                    ("model", model),
                    ("prompt", &prepared),
                    ("cwd", cwd),
                    ("usageFile", usage),
                    ("mode", mode),
                ],
            )?);
        }
    }
    Ok((args, on_stdin.then_some(prepared)))
}

pub fn build(
    cfg: &Value,
    id: &str,
    model: &str,
    request: &Value,
    prompt: &str,
    usage_file: &Path,
) -> Result<Invocation, String> {
    let adapter = &cfg["adapters"][id];
    if adapter["transport"] == "acp" {
        let mode = request["mode"].as_str().ok_or("Missing mode")?;
        if adapter["enabled"] == false
            || (request["probe"] != true && adapter["capabilities"][mode] == false)
        {
            return Err("Mode disabled".into());
        }
        let mut args = if adapter["command"].is_array() {
            strings(&adapter["command"], "command")?
                .into_iter()
                .skip(1)
                .collect()
        } else {
            Vec::new()
        };
        if id == "opencode" {
            args.push("acp".to_owned())
        }
        let mut invocation = resolve_program(cfg, id, args, None)?;
        invocation.acp =
            Some(json!({"cfg":cfg,"id":id,"model":model,"request":request,"prompt":prompt}));
        return Ok(invocation);
    }
    let (args, stdin) = build_arguments(cfg, id, model, request, prompt, usage_file)?;
    resolve_program(cfg, id, args, stdin)
}

pub(crate) fn resolve_program(
    cfg: &Value,
    id: &str,
    mut args: Vec<String>,
    stdin: Option<String>,
) -> Result<Invocation, String> {
    let mut program =
        crate::status::locate(id, &cfg["adapters"][id]).ok_or("Executable not found")?;
    let suffix = program
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if matches!(suffix.as_str(), "cmd" | "bat" | "ps1") {
        return Err("Unsupported shell wrapper; configure a real executable or Node script".into());
    }
    let mut head = [0; 256];
    let node_script = File::open(&program)
        .and_then(|mut file| file.read(&mut head))
        .ok()
        .is_some_and(|size| {
            let line = String::from_utf8_lossy(&head[..size]);
            line.lines().next().is_some_and(|line| {
                line.starts_with("#!")
                    && line.split_whitespace().any(|word| {
                        word == "node" || word.ends_with("/node") || word.ends_with("\\node")
                    })
            })
        });
    if matches!(suffix.as_str(), "js" | "mjs" | "cjs") || node_script {
        let node = crate::status::locate("node", &json!({"command": ["node"]}))
            .ok_or("Node executable not found")?;
        args.insert(
            0,
            program
                .to_str()
                .ok_or("Invalid executable path")?
                .to_owned(),
        );
        program = node;
    }
    Ok(Invocation {
        acp: None,
        program,
        args,
        stdin,
    })
}

fn flatten(value: Value, output: &mut Vec<Value>, depth: usize) {
    if depth > 4 {
        return;
    }
    if let Some(items) = value.as_array() {
        for item in items {
            flatten(item.clone(), output, depth + 1);
        }
    } else if value.is_object() {
        output.push(value.clone());
        for key in ["events", "items", "content", "message"] {
            if let Some(child) = value.get(key) {
                flatten(child.clone(), output, depth + 1);
            }
        }
    }
}

fn objects(text: &str) -> Vec<Value> {
    let mut output = Vec::new();
    if let Ok(value) = serde_json::from_str(text) {
        flatten(value, &mut output, 0);
        return output;
    }
    for line in text.lines() {
        if let Ok(value) = serde_json::from_str(line) {
            flatten(value, &mut output, 0);
        }
    }
    if output.is_empty() {
        let mut rest = text;
        while let Some(index) = rest.find(['{', '[']) {
            rest = &rest[index..];
            let mut stream = serde_json::Deserializer::from_str(rest).into_iter::<Value>();
            if let Some(Ok(value)) = stream.next() {
                flatten(value, &mut output, 0);
                rest = &rest[stream.byte_offset()..];
            } else {
                rest = &rest[1..];
            }
        }
    }
    output
}

fn last<'a>(objects: &'a [Value], kind: &str) -> Option<&'a Value> {
    objects.iter().rev().find(|value| value["type"] == kind)
}

fn str_of(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}

fn first_text<'a>(values: &[&'a Value]) -> &'a str {
    values
        .iter()
        .find_map(|value| value.as_str().filter(|text| !text.is_empty()))
        .unwrap_or("")
}

fn as_object(value: &Value) -> Value {
    if value.is_object() {
        value.clone()
    } else {
        json!({})
    }
}

fn finite(values: &[&Value]) -> Value {
    values
        .iter()
        .find(|value| value.as_f64().is_some_and(f64::is_finite))
        .map(|value| (*value).clone())
        .unwrap_or(Value::Null)
}

fn number(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .or_else(|| value.as_str()?.trim().parse().ok())
        .filter(|n: &f64| n.is_finite())
}

fn deep_number(value: &Value, key: &str) -> Option<f64> {
    if let Some(value) = value.get(key).and_then(Value::as_f64) {
        return Some(value);
    }
    if let Some(object) = value.as_object() {
        return object.values().find_map(|value| deep_number(value, key));
    }
    value
        .as_array()?
        .iter()
        .find_map(|value| deep_number(value, key))
}

fn limit(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

fn tail(text: &str, max: usize) -> &str {
    let index = text
        .char_indices()
        .rev()
        .nth(max.saturating_sub(1))
        .map_or(0, |(index, _)| index);
    &text[index..]
}

fn quota_reset(text: &str) -> Value {
    static FULL: OnceLock<Regex> = OnceLock::new();
    static TIME: OnceLock<Regex> = OnceLock::new();
    let full = FULL.get_or_init(|| Regex::new(
        r"(?i)(20\d{2}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)"
    ).unwrap());
    if let Some(raw) = full.captures(text).and_then(|captures| captures.get(1)) {
        let raw = raw.as_str().replace('/', "-").replace(' ', "T");
        let offset = DateTime::parse_from_rfc3339(&raw)
            .ok()
            .or_else(|| DateTime::parse_from_str(&raw, "%Y-%m-%dT%H:%M:%S%.f%z").ok());
        if let Some(at) = offset {
            return json!(at
                .with_timezone(&Utc)
                .to_rfc3339_opts(SecondsFormat::Millis, true));
        }
        for format in ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%dT%H:%M"] {
            if let Ok(at) = NaiveDateTime::parse_from_str(&raw, format) {
                if let Some(at) = Local.from_local_datetime(&at).single() {
                    return json!(at
                        .with_timezone(&Utc)
                        .to_rfc3339_opts(SecondsFormat::Millis, true));
                }
            }
        }
    }
    let time = TIME.get_or_init(|| {
        Regex::new(r"(?:将在|将于|会在)\s*(\d{1,2}:\d{2})\s*(?:重置|恢复)").unwrap()
    });
    if let Some(raw) = time.captures(text).and_then(|captures| captures.get(1)) {
        if let Ok(time) = NaiveTime::parse_from_str(raw.as_str(), "%H:%M") {
            let now = Local::now();
            let mut date = now.date_naive().and_time(time);
            if date <= now.naive_local() {
                date += Duration::days(1);
            }
            if let Some(at) = Local.from_local_datetime(&date).single() {
                return json!(at
                    .with_timezone(&Utc)
                    .to_rfc3339_opts(SecondsFormat::Millis, true));
            }
        }
    }
    Value::Null
}

pub fn classify_error(
    text: &str,
    stderr: &str,
    stdout: &str,
    code: i32,
    timed_out: bool,
    spawn_error: bool,
) -> Value {
    static ENV: OnceLock<Regex> = OnceLock::new();
    static QUOTA: OnceLock<Regex> = OnceLock::new();
    static AUTH: OnceLock<Regex> = OnceLock::new();
    let haystack = format!("{text}\n{stderr}\n{}", tail(stdout, 8000));
    let haystack = haystack.trim();
    if timed_out {
        let lines: Vec<_> = haystack
            .lines()
            .rev()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .take(5)
            .map(|line| {
                if line.chars().count() > 220 {
                    format!("{}…", limit(line, 220))
                } else {
                    line.to_owned()
                }
            })
            .collect();
        let details = lines.into_iter().rev().collect::<Vec<_>>().join("\n");
        let message = if details.is_empty() {
            "Process exceeded its timeout and produced no output.".to_owned()
        } else {
            format!(
                "Process exceeded its timeout; last output:\n{}",
                tail(&details, 900)
            )
        };
        return json!({"kind": "timeout", "message": message});
    }
    let message = limit(
        if haystack.is_empty() {
            "no output"
        } else {
            haystack
        },
        2500,
    );
    if spawn_error || ENV.get_or_init(|| Regex::new(
        r"(?i)ENOENT|EACCES|EPERM|EADDRINUSE|not recognized as an internal|无法识别|command not found"
    ).unwrap()).is_match(haystack) {
        return json!({"kind": "env", "message": message});
    }
    if QUOTA.get_or_init(|| Regex::new(
        r"(?i)quota|usage limit|rate limit|429|402|额度|频率限制|余额不足|无可用资源包|exceeded your|payment required|limits? reached"
    ).unwrap()).is_match(haystack) {
        return json!({"kind": "quota", "message": message, "resetAt": quota_reset(haystack)});
    }
    if AUTH.get_or_init(|| Regex::new(
        r"(?i)not logged in|not authenticated|authentication required|unauthori[sz]ed|incorrect api key|invalid api key|invalid token|401|请登录|未登录|登录已过期|oauth[^\n]*(?:expired|failed)|re-?authenticate"
    ).unwrap()).is_match(haystack) {
        return json!({"kind": "auth", "message": message});
    }
    let mut error = json!({"kind": "task", "message": message});
    if code != 0 {
        error["exitCode"] = json!(code);
    }
    error
}

fn base(id: &str, code: i32) -> Value {
    json!({"adapter":id,"ok":false,"code":code,"timedOut":false,"sessionId":null,"text":"","cost":{},"usage":{},"meta":{},"error":null})
}

fn result_records(id: &str, events: &[Value], result: &mut Value) -> bool {
    let record = last(events, "result").or_else(|| {
        if id == "qoder" {
            events
                .iter()
                .rev()
                .find(|event| event.get("result").is_some())
        } else {
            None
        }
    });
    let Some(record) = record else { return false };
    let usage = &record["usage"];
    result["text"] = json!(str_of(&record["result"]));
    let session = first_text(&[&record["session_id"], &record["sessionId"]]);
    result["sessionId"] = if session.is_empty() {
        Value::Null
    } else {
        json!(session)
    };
    let credits = if id == "qoder" {
        record["total_credits"].as_f64().or_else(|| {
            let list: Vec<_> = record["modelUsage"]
                .as_object()?
                .values()
                .filter_map(|model| model["credits"].as_f64())
                .collect();
            (!list.is_empty()).then(|| list.iter().sum())
        })
    } else {
        deep_number(record, "credit").or_else(|| deep_number(record, "credits"))
    };
    result["cost"] =
        json!({"credits":credits,"usd":finite(&[&record["total_cost_usd"]]),"unit":"credits"});
    result["usage"] = json!({
        "inputTokens":finite(&[&usage["input_tokens"],&usage["inputTokens"]]),
        "outputTokens":finite(&[&usage["output_tokens"],&usage["outputTokens"]]),
        "cacheReadTokens":finite(&[&usage["cache_read_input_tokens"],&usage["cacheReadInputTokens"]]),
        "cacheWriteTokens":finite(&[&usage["cache_creation_input_tokens"],&usage["cacheCreationInputTokens"]])
    });
    result["meta"] = json!({"subtype":record["subtype"],"permissionDenials":record.get("permission_denials").cloned().unwrap_or(json!([]))});
    if id == "qoder" {
        result["usage"]["contextUsageRatio"] = finite(&[&usage["context_usage_ratio"]]);
        result["meta"]["stopReason"] = record["stop_reason"].clone();
        result["meta"]["fastModeState"] = record["fast_mode_state"].clone();
    } else {
        result["meta"]["numTurns"] = finite(&[&record["num_turns"]]);
    }
    record["is_error"] != true && (record["subtype"].is_null() || record["subtype"] == "success")
}

fn opencode(events: &[Value], result: &mut Value) -> bool {
    let mut texts = Vec::new();
    let mut totals = [0.0; 5];
    let mut usd = None;
    let mut steps = 0;
    let mut reason = Value::Null;
    for event in events {
        if event["sessionID"]
            .as_str()
            .is_some_and(|value| !value.is_empty())
        {
            result["sessionId"] = event["sessionID"].clone();
        }
        if event["type"] == "text" {
            if let Some(text) = event["part"]["text"].as_str() {
                texts.push(text);
            }
        }
        if event["type"] == "step_finish" {
            steps += 1;
            let part = &event["part"];
            if !part["reason"].is_null() {
                reason = part["reason"].clone();
            }
            if let Some(cost) = number(&part["cost"]) {
                usd = Some(usd.unwrap_or(0.0) + cost);
            }
            let t = &part["tokens"];
            for (sum, value) in totals.iter_mut().zip([
                &t["input"],
                &t["output"],
                &t["reasoning"],
                &t["cache"]["read"],
                &t["cache"]["write"],
            ]) {
                *sum += number(value).unwrap_or(0.0);
            }
        }
    }
    result["text"] = json!(texts.join("\n").trim());
    result["cost"] = json!({"usd":usd,"unit":"usd"});
    result["usage"] = json!({"inputTokens":totals[0],"outputTokens":totals[1],"reasoningTokens":totals[2],"cacheReadTokens":totals[3],"cacheWriteTokens":totals[4]});
    result["meta"] = json!({"steps":steps,"finishReason":reason});
    !events.iter().any(|event| {
        event["type"] == "error" && (!event["error"].is_null() || !event["message"].is_null())
    })
}

fn copilot(events: &[Value], result: &mut Value, usage: &Value) -> bool {
    let empty = Value::Null;
    let record = last(events, "result").unwrap_or(&empty);
    let session_error = last(events, "session.error");
    let message = events
        .iter()
        .rev()
        .find_map(|event| {
            (event["type"] == "assistant.message")
                .then_some(str_of(&event["data"]["content"]))
                .filter(|text| !text.trim().is_empty())
        })
        .unwrap_or("");
    let exit_code = record["exitCode"]
        .as_i64()
        .unwrap_or(result["code"].as_i64().unwrap_or(-1));
    let premium = finite(&[
        &usage["totalPremiumRequestCost"],
        &record["usage"]["premiumRequests"],
    ]);
    result["sessionId"] = record["sessionId"].clone();
    result["text"] = json!(message);
    result["cost"] = json!({"credits":number(&usage["totalNanoAiu"]).map(|n| n / 1e9),"premiumRequests":premium,"usd":null,"unit":"credits"});
    result["usage"] = json!({"inputTokens":finite(&[&usage["lastCallInputTokens"]]),"outputTokens":finite(&[&usage["lastCallOutputTokens"]]),"premiumRequests":premium});
    result["meta"] = json!({"model":usage["currentModel"],"filesModified":usage["codeChanges"]["filesModifiedCount"],"sessionErrorType":session_error.map(|e| &e["data"]["errorType"])});
    session_error.is_none() && exit_code == 0
}

fn trae(events: &[Value], result: &mut Value) -> bool {
    let message = events
        .iter()
        .rev()
        .find_map(|event| {
            ((event["type"] == "item.completed" || event["type"] == "item.updated")
                && event["item"]["type"] == "agent_message")
                .then_some(str_of(&event["item"]["text"]))
                .filter(|text| !text.trim().is_empty())
        })
        .unwrap_or("");
    result["text"] = json!(message);
    result["sessionId"] =
        last(events, "thread.started").map_or(Value::Null, |event| event["thread_id"].clone());
    result["cost"] = json!({"unit":"tokens"});
    if let Some(event) = last(events, "turn.completed") {
        let usage = &event["usage"];
        result["usage"] = json!({"inputTokens":finite(&[&usage["input_tokens"]]),"outputTokens":finite(&[&usage["output_tokens"]]),"cachedInputTokens":finite(&[&usage["cached_input_tokens"]]),"reasoningOutputTokens":finite(&[&usage["reasoning_output_tokens"]])});
        return last(events, "turn.failed").is_none();
    }
    false
}

fn custom(events: &[Value], result: &mut Value, stdout: &str, stderr: &str, code: i32) -> bool {
    let record = events
        .iter()
        .rev()
        .find(|event| event["type"] == "result" || event["ok"].is_boolean());
    let output = if stderr.is_empty() { stdout } else { stderr };
    let Some(record) = record else {
        let message = if output.is_empty() {
            "CLI did not return a bridge-result-v1 result."
        } else {
            tail(output, 4000)
        };
        result["error"] = json!({"kind":"task","message":message});
        return false;
    };
    result["text"] = json!(str_of(&record["text"]));
    result["sessionId"] = record["sessionId"]
        .as_str()
        .map_or(Value::Null, |text| json!(text));
    for key in ["cost", "usage", "meta"] {
        result[key] = as_object(&record[key]);
    }
    result["meta"]["transport"] = json!("cli");
    result["meta"]["profile"] = json!("bridge-result-v1");
    if record["ok"] == true && code == 0 {
        return true;
    }
    let raw = &record["error"];
    let kind = raw["kind"]
        .as_str()
        .filter(|kind| {
            [
                "auth",
                "quota",
                "timeout",
                "env",
                "task",
                "transient",
                "verify",
                "policy",
            ]
            .contains(kind)
        })
        .unwrap_or("task");
    let mut message = first_text(&[raw, &raw["message"]]).trim().to_owned();
    if message.is_empty() {
        message = tail(output, 4000).to_owned();
    }
    if message.is_empty() {
        message = format!("CLI exited with code {code}.");
    }
    result["error"] = json!({"kind":kind,"message":message});
    false
}

fn normalized_denials(result: &mut Value, events: &[Value]) {
    let mut items = Vec::<Value>::new();
    let mut count = 0;
    let mut present = result["meta"].get("permissionDenials").is_some();
    let sources = std::iter::once(&result["meta"]["permissionDenials"]).chain(
        events.iter().flat_map(|event| {
            ["permissionDenials", "permission_denials", "denials"]
                .into_iter()
                .filter_map(move |key| event.get(key))
        }),
    );
    for value in sources {
        present |= !value.is_null();
        let entries = value.as_array().or_else(|| value["items"].as_array());
        if let Some(entries) = entries {
            for entry in entries {
                let field = |keys: &[&str]| -> Value {
                    keys.iter()
                        .find_map(|key| {
                            entry
                                .get(key)?
                                .as_str()
                                .filter(|text| !text.trim().is_empty())
                        })
                        .map_or(Value::Null, |text| json!(text.trim()))
                };
                let mut path = field(&["file_path", "path", "filepath", "target", "file"]);
                if path.is_null() {
                    path = ["file_path", "path", "filepath", "target", "file"]
                        .iter()
                        .find_map(|key| entry["tool_input"].get(key)?.as_str())
                        .map_or(Value::Null, |text| json!(text.trim()));
                }
                let item = if let Some(text) = entry.as_str().filter(|text| !text.trim().is_empty())
                {
                    json!({"tool":null,"path":null,"reason":limit(text,500),"reasonType":null})
                } else if entry.is_object() {
                    json!({"tool":field(&["tool_name","tool","name"]),"path":path,
                        "reason":limit(str_of(&field(&["message","decision_reason","reason"])),500),
                        "reasonType":field(&["decision_reason_type","reasonType"])})
                } else {
                    continue;
                };
                if !items.contains(&item) {
                    items.push(item);
                }
            }
        }
        count = count.max(
            value
                .as_u64()
                .or_else(|| value["count"].as_u64())
                .unwrap_or(0),
        );
    }
    if present {
        count = count.max(items.len() as u64);
        result["meta"]["permissionDenials"] = json!({"count":count,"items":items});
    }
}

#[cfg(test)]
pub fn parse(id: &str, stdout: &str, stderr: &str, code: i32) -> Value {
    parse_outcome(id, stdout, stderr, code, false, false, None)
}

pub fn parse_with_usage(
    id: &str,
    stdout: &str,
    stderr: &str,
    code: i32,
    usage_file: &Path,
) -> Value {
    parse_outcome(id, stdout, stderr, code, false, false, Some(usage_file))
}

pub fn parse_outcome(
    id: &str,
    stdout: &str,
    stderr: &str,
    code: i32,
    timed_out: bool,
    spawn_error: bool,
    usage_file: Option<&Path>,
) -> Value {
    let events = objects(stdout);
    let mut result = base(id, code);
    let usage = usage_file
        .and_then(|path| fs::read(path).ok())
        .and_then(|data| serde_json::from_slice::<Value>(&data).ok())
        .unwrap_or(Value::Null);
    let success = match id {
        "qoder" | "codebuddy" => result_records(id, &events, &mut result),
        "opencode" => opencode(&events, &mut result),
        "copilot" => copilot(&events, &mut result, &usage),
        "trae" => trae(&events, &mut result),
        _ => custom(&events, &mut result, stdout, stderr, code),
    };
    let truncated = stdout.starts_with("[output truncated]\n");
    let ok = success && code == 0 && !timed_out && !spawn_error && !truncated;
    result["ok"] = json!(ok);
    result["timedOut"] = json!(timed_out);
    if ok {
        result["error"] = Value::Null;
    } else if timed_out || spawn_error || result["error"].is_null() {
        result["error"] = classify_error(
            str_of(&result["text"]),
            stderr,
            stdout,
            code,
            timed_out,
            spawn_error,
        );
        if !timed_out && !spawn_error && id == "copilot" {
            if let Some(event) = last(&events, "session.error") {
                let data = &event["data"];
                let status = number(&data["statusCode"]);
                if matches!(status, Some(401.0 | 403.0)) {
                    result["error"]["kind"] = json!("auth");
                } else if data["errorType"] == "quota" || matches!(status, Some(402.0 | 429.0)) {
                    result["error"]["kind"] = json!("quota");
                    result["error"]["resetAt"] = quota_reset(str_of(&data["message"]));
                }
            }
        }
    }
    if truncated && !timed_out && !spawn_error {
        result["error"] = json!({"kind":"task","message":"Output limit exceeded; complete permission evidence is unavailable."});
    }
    let mut denial_events = events;
    denial_events.extend(objects(stderr));
    normalized_denials(&mut result, &denial_events);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn constructs_cli_arguments_and_denies_unsupported_modes() {
        let cfg = crate::config::defaults();
        let cwd = std::env::temp_dir();
        let mut request = json!({"cwd":cwd,"mode":"read"});
        let usage = cwd.join("usage.json");
        assert!(build_arguments(&cfg, "opencode", "model", &request, "review", &usage).is_err());
        let (qoder, stdin) =
            build_arguments(&cfg, "qoder", "Fast", &request, "review", &usage).unwrap();
        assert!(qoder
            .windows(2)
            .any(|args| args == ["--permission-mode", "default"]));
        assert!(stdin.unwrap().contains("Read-only task"));
        let (trae, _) = build_arguments(&cfg, "trae", "model", &request, "review", &usage).unwrap();
        assert!(trae.windows(2).any(|args| args == ["-s", "read-only"]));
        assert!(!trae.contains(&"--permission-mode".to_owned()));
        let (copilot, stdin) =
            build_arguments(&cfg, "copilot", "auto", &request, "review", &usage).unwrap();
        assert!(stdin.is_none());
        assert!(copilot
            .windows(2)
            .any(|args| args == ["--deny-tool", "shell(git push:*)"]));
        assert_eq!(copilot[copilot.len() - 2], "-p");
        assert!(!copilot.contains(&"--allow-all-tools".to_owned()));
        request["mode"] = json!("write");
        let (codebuddy, _) =
            build_arguments(&cfg, "codebuddy", "model", &request, "fix", &usage).unwrap();
        assert!(codebuddy.contains(&"-y".to_owned()));
        request["readRoots"] = json!([cwd]);
        assert!(build_arguments(&cfg, "qoder", "Fast", &request, "fix", &usage).is_err());
        request["mode"] = json!("read");
        assert!(build_arguments(&cfg, "trae", "model", &request, "review", &usage).is_err());
    }

    #[test]
    fn parses_builtin_protocols_and_preserves_denials() {
        let qoder = parse(
            "qoder",
            r#"{"type":"result","subtype":"success","is_error":false,"result":"中文","total_credits":1.25,"session_id":"ses_1","permission_denials":[{"tool_name":"Read","tool_input":{"file_path":"locked"}}]}"#,
            "",
            0,
        );
        assert_eq!(qoder["ok"], true);
        assert_eq!(qoder["text"], "中文");
        assert_eq!(qoder["cost"]["credits"], 1.25);
        assert_eq!(qoder["meta"]["permissionDenials"]["count"], 1);
        assert_eq!(
            qoder["meta"]["permissionDenials"]["items"][0]["path"],
            "locked"
        );
        let opencode = parse(
            "opencode",
            r#"[{"type":"text","sessionID":"s1","part":{"text":"done"}},{"type":"step_finish","part":{"cost":0.02,"tokens":{"input":10,"cache":{"read":3}}}}]"#,
            "",
            0,
        );
        assert_eq!(opencode["ok"], true);
        assert_eq!(opencode["text"], "done");
        assert_eq!(opencode["usage"]["cacheReadTokens"].as_f64(), Some(3.0));
        let trae = parse(
            "trae",
            r#"{"type":"turn.failed","error":{"message":"quota exceeded"}}"#,
            "",
            0,
        );
        assert_eq!(trae["ok"], false);
        assert_eq!(trae["error"]["kind"], "quota");
        let copilot = parse(
            "copilot",
            r#"{"type":"session.error","data":{"statusCode":403,"message":"denied"}}"#,
            "",
            0,
        );
        assert_eq!(copilot["error"]["kind"], "auth");
        let codebuddy = parse(
            "codebuddy",
            r#"{"type":"result","result":"done","usage":{"input_tokens":5}}"#,
            "",
            0,
        );
        assert_eq!(codebuddy["usage"]["inputTokens"], 5);
    }

    #[test]
    fn failure_precedes_result_records_and_custom_errors_are_structured() {
        let output = r#"{"type":"result","ok":true,"text":"done"}"#;
        assert_eq!(parse("custom", output, "", 0)["ok"], true);
        assert_eq!(parse("custom", output, "", 1)["ok"], false);
        assert_eq!(
            parse_outcome("custom", output, "401", 0, true, false, None)["error"]["kind"],
            "timeout"
        );
        assert_eq!(
            parse(
                "custom",
                r#"{"ok":false,"error":{"kind":"quota","message":"exhausted"}}"#,
                "",
                0
            )["error"]["kind"],
            "quota"
        );
        assert_eq!(
            parse(
                "custom",
                r#"{"ok":false,"error":{"kind":"unknown","message":"failed"}}"#,
                "",
                0
            )["error"]["kind"],
            "task"
        );
        assert_eq!(
            classify_error(
                "429 quota resets at 2026-12-18T12:00:00+08:00",
                "",
                "",
                1,
                false,
                false
            )["resetAt"],
            "2026-12-18T04:00:00.000Z"
        );
        assert_eq!(
            classify_error("spawn x ENOENT", "", "", 1, false, false)["kind"],
            "env"
        );
    }
}
