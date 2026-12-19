use crate::{
    adapters::{self, Invocation},
    config, process, storage, Relay,
};
use chrono::Utc;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Instant,
};

fn now() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
fn save(dir: &Path, run: &Value) -> Result<(), String> {
    storage::update(dir, "run", |v| {
        *v = run.clone();
        Ok(())
    })
}
fn stage(cwd: &Path, stage: &Value) -> Result<(), String> {
    let id = stage["id"].as_str().ok_or("Invalid stage")?;
    let hash = stage["baseline"].as_str().ok_or("Missing baseline")?;
    if id.is_empty()
        || id.len() > 80
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        || !matches!(hash.len(), 40 | 64)
        || !hash
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        || stage
            .as_object()
            .unwrap()
            .keys()
            .any(|k| !matches!(k.as_str(), "id" | "baseline" | "handoff"))
        || stage
            .get("handoff")
            .is_some_and(|v| !v.as_str().is_some_and(|s| s.encode_utf16().count() <= 4000))
    {
        return Err("Invalid stage metadata".into());
    }
    let git = |args: &[&str]| -> Result<String, String> {
        let o = Command::new("git")
            .current_dir(cwd)
            .args(args)
            .output()
            .map_err(|e| e.to_string())?;
        if !o.status.success() {
            return Err("Git check failed".into());
        }
        Ok(String::from_utf8_lossy(&o.stdout).trim().to_owned())
    };
    if git(&["rev-parse", "HEAD"])? != hash
        || !git(&["status", "--porcelain", "--untracked-files=all"])?.is_empty()
    {
        return Err("Stage requires a clean baseline".into());
    }
    let gitdir = PathBuf::from(git(&["rev-parse", "--absolute-git-dir"])?);
    for marker in [
        "MERGE_HEAD",
        "CHERRY_PICK_HEAD",
        "REVERT_HEAD",
        "rebase-merge",
        "rebase-apply",
        "sequencer",
    ] {
        if gitdir.join(marker).exists() {
            return Err("Git operation in progress".into());
        }
    }
    Ok(())
}

fn normalize(args: &Value, cfg: &Value, home: &Path) -> Result<Value, String> {
    let mode = match args.get("mode") {
        None => "write",
        Some(v) if v == "write" || v == "read" => v.as_str().unwrap(),
        _ => return Err("Invalid mode".into()),
    };
    let task = args["task"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 120000)
        .ok_or("Missing or oversized task")?;
    let cwd = PathBuf::from(args["cwd"].as_str().ok_or("Missing cwd")?);
    if !cwd.is_absolute() || !cwd.is_dir() {
        return Err("Expected absolute workspace directory".into());
    }
    let cwd = cwd.canonicalize().map_err(|e| e.to_string())?;
    let home = home.canonicalize().map_err(|e| e.to_string())?;
    if cwd.starts_with(&home) || home.starts_with(&cwd) {
        return Err("Workspace and state must be separate".into());
    }
    let array = |name: &str| -> Result<Vec<String>, String> {
        match args.get(name) {
            None => Ok(vec![]),
            Some(v) => v
                .as_array()
                .ok_or("Expected array")?
                .iter()
                .map(|s| {
                    s.as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                        .ok_or("Invalid string".into())
                })
                .collect(),
        }
    };
    let verify = array("verify")?;
    if mode == "write" && verify.is_empty() {
        return Err("Write requires verification".into());
    }
    let denied=regex::Regex::new(r"(?i)(?:^|[\s;&|])(?:git\s+push|rm\s+-rf|Remove-Item\s+.*-Recurse|format\s+[a-z]:|shutdown\b|Stop-Computer\b)").unwrap();
    if verify
        .iter()
        .any(|c| denied.is_match(c) || c.contains(['\r', '\n']))
    {
        return Err("Refused verification command".into());
    }
    let ids = config::agent_ids(cfg);
    if array("order")?.iter().any(|i| !ids.contains(i)) {
        return Err("Unknown agent".into());
    }
    let order = match args.get("adapter") {
        Some(v) => vec![v
            .as_str()
            .filter(|id| ids.iter().any(|i| i == id))
            .ok_or("Unknown adapter")?
            .to_owned()],
        None if args.get("stage").is_some() && args.get("order").is_some() => {
            let mut order = Vec::new();
            for id in array("order")? {
                if !order.contains(&id) {
                    order.push(id);
                }
            }
            if order.is_empty() {
                return Err("Staged order must list one or more agents".into());
            }
            order
        }
        None => config::order_with_override(cfg, mode, args.get("order")),
    };
    if let Some(v) = args.get("stage") {
        if mode != "write" {
            return Err("Stage requires write".into());
        }
        stage(&cwd, v)?
    }
    if args.get("timeout_sec").is_some_and(|v| !v.is_number()) {
        return Err("Invalid timeout".into());
    }
    let timeout = config::parse_run_timeout(args.get("timeout_sec"), "timeout_sec")?;
    let auto_fallback = args["auto_fallback"]
        .as_bool()
        .or_else(|| args["autoFallback"].as_bool())
        .unwrap_or_else(|| cfg["policy"]["autoFallback"] == true);
    let configured_max = crate::auto_fallback::normalize_max_auto_fallbacks(
        cfg["policy"].get("maxAutoFallbacks"),
        1,
    );
    let max_auto_fallbacks = crate::auto_fallback::normalize_max_auto_fallbacks(
        args.get("max_auto_fallbacks")
            .or_else(|| args.get("maxAutoFallbacks")),
        configured_max,
    );
    let mut request = json!({"task":task,"mode":mode,"cwd":cwd.to_string_lossy().trim_start_matches(r"\\?\"),
        "verify":verify,"order":order,"readRoots":array("read_roots")?,"model":args["model"],
        "maxAttempts":args["max_attempts"].as_u64().unwrap_or_else(||cfg["policy"]["maxAttempts"].as_u64().unwrap_or(4)),
        "autoFallback":auto_fallback,"maxAutoFallbacks":max_auto_fallbacks,
        "force":args["force"]==true});
    if let Some(t) = timeout {
        request["timeoutSec"] = json!(t)
    }
    if let Some(v) = args.get("stage") {
        request["stage"] = v.clone()
    }
    Ok(request)
}

impl Relay {
    pub fn probe(&self, id: &str) -> Result<Value, String> {
        let cfg = self.config()?;
        if !config::agent_ids(&cfg).iter().any(|i| i == id) {
            return Err("Unknown agent".into());
        }
        if let Some(reason) = config::adapter_exclusion(&cfg, id, self.host.as_deref(), false) {
            return Err(reason.into());
        }
        fs::create_dir_all(&self.home).map_err(|e| e.to_string())?;
        let _guard = acquire(&self.home)?;
        let dir = std::env::temp_dir().join(format!(
            "relay-probe-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap()
        ));
        fs::create_dir(&dir).map_err(|e| e.to_string())?;
        let usage = dir.join("usage.json");
        let model = cfg["adapters"][id]["models"]["smoke"][0]
            .as_str()
            .unwrap_or("");
        let start = Instant::now();
        let outcome = (|| {
            let req = json!({"cwd":dir,"mode":"read","allowPermissions":false,"probe":true});
            let inv = adapters::build(
                &cfg,
                id,
                model,
                &req,
                "Reply with OK only. Do not use tools or change files.",
                &usage,
            )?;
            let output = process::execute(
                inv,
                &dir,
                &dir,
                cfg["probe"]["liveTimeoutSec"]
                    .as_f64()
                    .unwrap_or(120.)
                    .clamp(1., 600.),
                2097152,
            )?;
            if output.truncated {
                return Ok(
                    json!({"ok":false,"error":{"kind":"task","message":"Agent output exceeded the configured limit"}}),
                );
            }
            if cfg["adapters"][id]["transport"] == "acp" && output.code == 0 {
                return serde_json::from_str(&output.stdout)
                    .map_err(|_| "Invalid ACP response".to_string());
            }
            Ok::<_, String>(adapters::parse_outcome(
                id,
                &output.stdout,
                &output.stderr,
                output.code,
                output.timed_out,
                false,
                Some(&usage),
            ))
        })();
        let _ = fs::remove_dir_all(&dir);
        let result = outcome?;
        let ok = result["ok"] == true;
        let kind = result["error"]["kind"].as_str();
        let live = json!({"at":now(),"ok":ok,"model":model,"latencyMs":start.elapsed().as_millis(),"errorKind":kind,"cost":result["cost"]});
        storage::update(&self.home, "state", |s| {
            if s.is_null() {
                *s = json!({"version":1,"adapters":{}})
            }
            if !s["adapters"].is_null() && !s["adapters"].is_object() {
                return Err("Invalid adapter state".into());
            }
            let item = &mut s["adapters"][id];
            if !item.is_object() {
                *item = json!({})
            }
            item["live"] = live.clone();
            item["lastError"] = result["error"].clone();
            if ok || kind == Some("quota") {
                item["quota"] = json!({"status":if ok{"ok"}else{"exhausted"},"observedAt":now(),"resetAt":result["error"]["resetAt"]})
            }
            let minutes = cfg["policy"]["cooldownMinutes"][kind.unwrap_or("")]
                .as_i64()
                .unwrap_or(0)
                .clamp(0, 525600);
            item["cooldownKind"] = json!(kind);
            item["cooldownUntil"] = if minutes == 0 {
                Value::Null
            } else {
                json!((Utc::now() + chrono::Duration::minutes(minutes)).to_rfc3339())
            };
            s["updatedAt"] = json!(now());
            Ok(())
        })?;
        let row = json!({"at":now(),"adapter":id,"mode":"smoke","ok":ok,"model":model,"cost":result["cost"],"errorKind":kind,"durationMs":live["latencyMs"]});
        fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.home.join("ledger.jsonl"))
            .and_then(|mut f| f.write_all(format!("{row}\n").as_bytes()))
            .map_err(|e| e.to_string())?;
        Ok(live)
    }

    pub fn start(&self, args: &Value) -> Result<Value, String> {
        let cfg = self.config()?;
        fs::create_dir_all(self.home.join("runs")).map_err(|e| e.to_string())?;
        let mut request = normalize(args, &cfg, &self.home)?;
        let id = format!(
            "run-{}-{}",
            Utc::now().format("%Y%m%d-%H%M%S-%9f"),
            std::process::id()
        );
        request["id"] = json!(id);
        let base = self
            .home
            .canonicalize()
            .map_err(|e| e.to_string())?
            .join("runs");
        if base.canonicalize().map_err(|e| e.to_string())? != base {
            return Err("Runs directory redirected".into());
        }
        let dir = base.join(&id);
        fs::create_dir(&dir).map_err(|e| e.to_string())?;
        let dir = self.run_base(&id)?;
        let at = now();
        let auto_fallback_state = json!({"enabled":request["autoFallback"],"max":request["maxAutoFallbacks"],"used":0,"events":[]});
        let mut run = json!({"id":id,"request":request,"controlVersion":1,"status":"starting","createdAt":at,"updatedAt":at,"attempts":[],"skipped":[],"autoFallback":auto_fallback_state});
        storage::update(&dir, "request", |v| {
            *v = request;
            Ok(())
        })?;
        save(&dir, &run)?;
        let spawned = Command::new(std::env::current_exe().map_err(|e| e.to_string())?)
            .arg("__worker")
            .arg(&id)
            .env("AGENT_BRIDGE_HOME", &self.home)
            .env("AGENT_BRIDGE_HOST", self.host.as_deref().unwrap_or(""))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
        match spawned {
            Ok(mut child) => {
                let pid = child.id();
                let _ = storage::update(&dir, "spawn", |v| {
                    *v = json!({"pid":pid});
                    Ok(())
                });
                std::thread::spawn(move || {
                    let _ = child.wait();
                });
            }
            Err(e) => {
                run["status"] = json!("failed");
                run["error"] = json!({"kind":"env","message":e.to_string()});
                save(&dir, &run)?;
                return Err(e.to_string());
            }
        }
        self.call(
            "bridge_wait",
            &json!({"run_id":id,"wait_seconds":args["wait_seconds"].as_f64().unwrap_or(0.)}),
        )
    }
    fn run_base(&self, id: &str) -> Result<PathBuf, String> {
        let dir = self
            .home
            .canonicalize()
            .map_err(|e| e.to_string())?
            .join("runs")
            .join(id);
        if dir.canonicalize().map_err(|e| e.to_string())? != dir {
            return Err("Run directory redirected".into());
        }
        Ok(dir)
    }
    pub fn worker(&self, id: &str) -> Result<(), String> {
        let mut run = self.run(id)?;
        if run["status"] != "starting" {
            return Err("Already started".into());
        }
        let dir = self.run_dir(id)?;
        let mut owner = fs::File::create_new(dir.join("worker.owner"))
            .map_err(|_| "Run has already been claimed")?;
        writeln!(owner, "{}", std::process::id()).map_err(|e| e.to_string())?;
        run["workerPid"] = json!(std::process::id());
        save(&dir, &run)?;
        let host = acquire(&self.home);
        let result = match &host {
            Ok(_) => self.work(&dir, &mut run),
            Err(message) => Err(message.clone()),
        };
        if result
            .as_ref()
            .is_err_and(|e| e.contains("termination unconfirmed"))
        {
            run["status"] = json!("interrupted");
            run["stop"] = json!({"state":"unconfirmed"});
        } else if run["cancellationObserved"] == true
            && run["error"]["kind"] != "policy"
            && run["error"]["kind"] != "permission"
        {
            run["status"] = json!("cancelled");
            run["stop"] =
                json!({"state":"confirmed","requestedAt":self.run(id)?["stop"]["requestedAt"]});
        } else if let Err(e) = result {
            run["status"] = json!("failed");
            if run["error"].is_null() {
                run["error"] = json!({"kind":"task","message":e})
            }
        } else {
            run["status"] = json!("succeeded");
            run["error"] = Value::Null
        }
        run["finishedAt"] = json!(now());
        run["updatedAt"] = run["finishedAt"].clone();
        let state_result = storage::update(&self.home, "state", |s| {
            if s.is_null() {
                *s = json!({"version":1,"adapters":{}})
            }
            s["lastRunId"] = json!(id);
            s["updatedAt"] = json!(now());
            Ok(())
        });
        if let Err(message) = state_result {
            run["stateWarning"] = json!(message);
        }
        save(&dir, &run)
    }
}

fn path_identity(path: &Path) -> PathBuf {
    let resolved = path
        .canonicalize()
        .unwrap_or_else(|_| std::path::absolute(path).unwrap_or_else(|_| path.to_owned()));
    let text = resolved.to_string_lossy();
    let text: &str = text.strip_prefix(r"\\?\").unwrap_or(&text);
    if cfg!(windows) {
        PathBuf::from(text.to_lowercase())
    } else {
        PathBuf::from(text)
    }
}

fn denial_path(candidate: &str) -> PathBuf {
    let candidate = Path::new(candidate);
    let absolute = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        std::env::current_dir().unwrap_or_default().join(candidate)
    };
    path_identity(&absolute)
}

fn has_needs_access(result: &Value) -> bool {
    let flagged = |text: &str| {
        text.lines().any(|line| {
            let lower = line.to_ascii_lowercase();
            lower
                .find("needs_access:")
                .is_some_and(|index| !lower[index + "needs_access:".len()..].trim().is_empty())
        })
    };
    flagged(result["text"].as_str().unwrap_or(""))
        || flagged(result["error"]["message"].as_str().unwrap_or(""))
}

fn denial_verdict(request: &Value, result: &Value, cwd: &Path) -> Option<Value> {
    let denials = &result["meta"]["permissionDenials"];
    let count = denials["count"]
        .as_u64()
        .or_else(|| denials.as_u64())
        .unwrap_or(0);
    if count == 0 {
        return None;
    }
    let mode = request["mode"].as_str().unwrap_or("write");
    let workspace = path_identity(cwd);
    let roots: Vec<PathBuf> = request["readRoots"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(|root| path_identity(Path::new(root)))
        .collect();
    let items = denials["items"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let mut blockers = Vec::new();
    for item in items {
        let path = item["path"].as_str().filter(|path| !path.trim().is_empty());
        let hit = path.is_some_and(|path| {
            let candidate = denial_path(path);
            candidate.starts_with(&workspace)
                || roots.iter().any(|root| candidate.starts_with(root))
        });
        if mode == "read" || hit || path.is_none() {
            blockers.push(item);
        }
    }
    if blockers.is_empty() {
        return None;
    }
    let mut paths = Vec::<String>::new();
    for item in &blockers {
        if let Some(path) = item["path"].as_str().filter(|path| !path.trim().is_empty()) {
            if !paths.iter().any(|existing| existing == path) {
                paths.push(path.to_owned());
            }
        }
    }
    let details = blockers
        .iter()
        .take(8)
        .map(|item| {
            let mut parts = vec![
                item["tool"].as_str().unwrap_or("tool").to_owned(),
                item["path"].as_str().unwrap_or("unknown path").to_owned(),
            ];
            if let Some(reason) = item["reasonType"]
                .as_str()
                .filter(|value| !value.is_empty())
            {
                parts.push(reason.to_owned());
            }
            parts.join(": ")
        })
        .collect::<Vec<_>>()
        .join("\n");
    let more = if paths.len() > 8 {
        format!("\n… {} more path(s)", paths.len() - 8)
    } else {
        String::new()
    };
    Some(json!({
        "kind": "permission_denied",
        "message": format!("Permission denied while reading authorized locations:\n{details}{more}"),
        "paths": paths
    }))
}

struct Lock {
    path: PathBuf,
    _exclusive: process::Guard,
}
impl Drop for Lock {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}
fn acquire(home: &Path) -> Result<Lock, String> {
    let canonical = home.canonicalize().map_err(|e| e.to_string())?;
    let key = format!(
        "host-{:x}",
        Sha256::digest(canonical.to_string_lossy().to_lowercase().as_bytes())
    );
    let exclusive = process::Guard::lock(&key)?;
    let path = home.join("run.lock");
    if let Some(owner) = storage::read(&path)? {
        let dead = owner["pid"]
            .as_u64()
            .and_then(|p| u32::try_from(p).ok())
            .is_some_and(process::definitely_exited);
        if !dead {
            return Err("Host busy".into());
        }
        fs::remove_file(&path).map_err(|e| e.to_string())?;
    }
    let mut file = fs::File::create_new(&path).map_err(|_| "Host busy")?;
    let guard = Lock {
        path,
        _exclusive: exclusive,
    };
    writeln!(
        file,
        "{}",
        json!({"pid":std::process::id(),"at":now(),"label":"relay worker"})
    )
    .map_err(|e| e.to_string())?;
    Ok(guard)
}

fn evidence(root: &Path) -> (std::collections::BTreeMap<PathBuf, Vec<u8>>, bool) {
    let mut files = std::collections::BTreeMap::new();
    let mut todo = vec![root.to_path_buf()];
    let mut incomplete = false;
    let mut budget = 128 * 1024 * 1024;
    while let Some(dir) = todo.pop() {
        let Ok(entries) = fs::read_dir(dir) else {
            incomplete = true;
            continue;
        };
        for entry in entries {
            let Ok(entry) = entry else {
                incomplete = true;
                continue;
            };
            if entry.file_name() == ".git" {
                continue;
            }
            let Ok(kind) = entry.file_type() else {
                incomplete = true;
                continue;
            };
            let path = entry.path();
            if kind.is_symlink() {
                incomplete = true;
                continue;
            }
            if kind.is_dir() {
                todo.push(path);
                continue;
            }
            if !kind.is_file() {
                incomplete = true;
                continue;
            }
            if files.len() >= 10000 {
                return (files, true);
            }
            let Ok(meta) = entry.metadata() else {
                incomplete = true;
                continue;
            };
            if meta.len() > budget {
                incomplete = true;
                continue;
            }
            budget -= meta.len();
            let Ok(mut file) = fs::File::open(&path) else {
                incomplete = true;
                continue;
            };
            let mut sha = Sha256::new();
            if std::io::copy(&mut file, &mut sha).is_err() {
                incomplete = true;
                continue;
            }
            files.insert(
                path.strip_prefix(root).unwrap().to_owned(),
                sha.finalize().to_vec(),
            );
        }
    }
    (files, incomplete)
}

fn git_ref(cwd: &Path, args: &[&str]) -> Option<String> {
    let output = Command::new("git")
        .current_dir(cwd)
        .args(args)
        .output()
        .ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

fn verify(command: &str, cwd: &Path, dir: &Path, timeout: f64) -> Result<Value, String> {
    let start = Instant::now();
    let inv = Invocation {
        acp: None,
        program: std::env::var_os("ComSpec")
            .map(PathBuf::from)
            .unwrap_or_else(|| "cmd.exe".into()),
        args: vec!["/d".into(), "/s".into(), "/c".into(), command.into()],
        stdin: None,
    };
    let out = process::execute(inv, cwd, dir, timeout, 2 * 1024 * 1024)?;
    Ok(
        json!({"command":command,"ok":out.code==0&&!out.timed_out&&!out.cancelled&&!out.truncated,"timedOut":out.timed_out,"cancelled":out.cancelled,"truncated":out.truncated,
        "code":out.code,"stdout":out.stdout.chars().take(4000).collect::<String>(),"stderr":out.stderr.chars().take(4000).collect::<String>(),"durationMs":start.elapsed().as_millis()}),
    )
}

impl Relay {
    fn work(&self, dir: &Path, run: &mut Value) -> Result<(), String> {
        if self.run(run["id"].as_str().unwrap())?["status"] != "starting" {
            return Err("Already started".into());
        }
        let cfg = self.config()?;
        let request = run["request"].clone();
        let cwd = Path::new(request["cwd"].as_str().ok_or("Invalid workspace")?);
        let mode = request["mode"].as_str().ok_or("Invalid mode")?;
        let key = format!(
            "{:x}",
            Sha256::digest(cwd.to_string_lossy().to_lowercase().as_bytes())
        );
        let _workspace = if mode == "write" {
            let guard = process::Guard::lock(&key)?;
            if std::env::temp_dir()
                .join(format!("agent-bridge-write-{key}.recovery.json"))
                .exists()
            {
                return Err("Workspace recovery required".into());
            }
            Some(guard)
        } else {
            None
        };
        let recovery = std::env::temp_dir().join(format!("agent-bridge-write-{key}.recovery.json"));
        if let Some(s) = request.get("stage") {
            stage(cwd, s)?
        }
        run["status"] = json!("running");
        run["workerPid"] = json!(std::process::id());
        run["updatedAt"] = json!(now());
        save(dir, run)?;
        let status = self.status(&cfg, &request)?;
        let log = self.home.join("logs").join(run["id"].as_str().unwrap());
        fs::create_dir_all(&log).map_err(|e| e.to_string())?;
        let mut count = 0u64;
        let order_ids: Vec<String> = request["order"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        let mut pending_fallback: Option<Value> = None;
        'candidates: for item in status["adapters"].as_array().unwrap() {
            let id = item["id"].as_str().unwrap();
            if !request["order"].as_array().unwrap().contains(&item["id"]) {
                continue;
            }
            let remaining_candidates: Vec<String> = order_ids
                .iter()
                .skip_while(|candidate| candidate.as_str() != id)
                .skip(1)
                .cloned()
                .collect();
            let a = &cfg["adapters"][id];
            if item["currentHost"] == true
                || item["disabled"] == true
                || a["capabilities"][mode] == false
                || item["installed"] != true
                || (!item["cooldown"].is_null() && request["force"] != true)
            {
                run["skipped"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!({"adapter":id,"reason":"unavailable or mode unsupported"}));
                continue;
            }
            if item["cacheHit"] != true {
                self.refresh_static(&cfg, id)?;
            }
            let current = self.status(&cfg, &request)?;
            let item = current["adapters"]
                .as_array()
                .unwrap()
                .iter()
                .find(|value| value["id"] == id)
                .ok_or("Agent disappeared during preflight")?;
            if item["installed"] != true
                || item["supported"] != true
                || (item["ready"] != true && request["force"] != true)
            {
                run["skipped"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!({"adapter":id,"reason":"static preflight rejected agent"}));
                continue;
            }
            let models = if let Some(model) = request["model"].as_str() {
                vec![json!(model)]
            } else {
                a["models"][mode].as_array().cloned().unwrap_or_default()
            };
            for model in models {
                if count >= request["maxAttempts"].as_u64().unwrap() {
                    return Err("Attempt limit".into());
                }
                if dir.join("stop-requested").is_dir() {
                    run["cancellationObserved"] = true.into();
                    return Err("Cancelled".into());
                }
                let model = model.as_str().ok_or("Invalid model")?;
                if model.starts_with('-') || model.chars().any(char::is_control) {
                    return Err("Invalid model".into());
                }
                let usage = log.join(format!("usage-{count}.json"));
                let prompt = format!(
                    "{}\n{}",
                    request["task"].as_str().unwrap(),
                    request["stage"]["handoff"].as_str().unwrap_or("")
                );
                let inv = match adapters::build(&cfg, id, model, &request, &prompt, &usage) {
                    Ok(inv) => inv,
                    Err(e) => {
                        run["skipped"]
                            .as_array_mut()
                            .unwrap()
                            .push(json!({"adapter":id,"reason":e}));
                        break;
                    }
                };
                if let Some(pending) = pending_fallback.take() {
                    let used = run["autoFallback"]["used"].as_u64().unwrap_or(0);
                    run["autoFallback"]["used"] = json!(used + 1);
                    run["autoFallback"]["events"]
                        .as_array_mut()
                        .unwrap()
                        .push(json!({
                            "at": now(),
                            "from": pending["from"],
                            "to": {"adapter": id},
                            "reason": pending["reason"],
                            "gates": pending["gates"],
                        }));
                    run["updatedAt"] = json!(now());
                    save(dir, run)?;
                }
                count += 1;
                let timeout = config::attempt_timeout(&cfg, id, request.get("timeoutSec"))?;
                let (before, partial) = evidence(cwd);
                let head = git_ref(cwd, &["rev-parse", "HEAD"]);
                let branch = git_ref(cwd, &["symbolic-ref", "--quiet", "HEAD"]);
                let upstream = git_ref(cwd, &["rev-parse", "@{upstream}"]);
                let start = Instant::now();
                storage::update(dir, "progress", |v| {
                    *v = json!({"phase":"agent","startedAt":now(),"deadlineAt":(Utc::now()+chrono::Duration::milliseconds((timeout*1000.) as i64)).to_rfc3339()});
                    Ok(())
                })?;
                if let Some(s) = request.get("stage") {
                    stage(cwd, s)?
                }
                if mode == "write" {
                    let mut marker = fs::File::create_new(&recovery).map_err(|e| e.to_string())?;
                    writeln!(marker, "{}", json!({"runId":run["id"],"at":now()}))
                        .map_err(|e| e.to_string())?;
                    marker.sync_all().map_err(|e| e.to_string())?;
                }
                let out = process::execute(
                    inv,
                    cwd,
                    dir,
                    timeout,
                    cfg["policy"]["maxOutputBytes"]
                        .as_u64()
                        .unwrap_or(8388608)
                        .min(67108864) as usize,
                )?;
                let mut result = if a["transport"] == "acp" && out.code == 0 {
                    serde_json::from_str(&out.stdout).map_err(|_| "Invalid ACP response")?
                } else {
                    adapters::parse_with_usage(id, &out.stdout, &out.stderr, out.code, &usage)
                };
                let denial_error = denial_verdict(&request, &result, cwd);
                if out.timed_out || out.cancelled {
                    if out.cancelled {
                        run["cancellationObserved"] = true.into();
                    }
                    let kind = if out.cancelled {
                        "cancelled"
                    } else {
                        "timeout"
                    };
                    result = json!({"ok":false,"error":{"kind":kind,"message":kind}})
                } else if out.truncated {
                    result = json!({"ok":false,"error":{"kind":"task","message":"Agent output exceeded the configured limit"}});
                }
                if result["ok"] == true {
                    if let Some(error) = denial_error.as_ref() {
                        result["ok"] = json!(false);
                        result["error"] = error.clone();
                    }
                }
                let mut checks = vec![];
                if result["ok"] == true && mode == "write" {
                    storage::update(dir, "progress", |v| {
                        *v = json!({"phase":"verification","startedAt":now()});
                        Ok(())
                    })?;
                    for cmd in request["verify"].as_array().unwrap() {
                        if dir.join("stop-requested").is_dir() {
                            run["cancellationObserved"] = true.into();
                            break;
                        }
                        checks.push(verify(
                            cmd.as_str().unwrap(),
                            cwd,
                            dir,
                            cfg["policy"]["verifyTimeoutSec"].as_f64().unwrap_or(300.),
                        )?);
                    }
                    if checks.len() != request["verify"].as_array().unwrap().len()
                        || checks.iter().any(|v| v["ok"] != true)
                    {
                        if checks.iter().any(|v| v["cancelled"] == true) {
                            run["cancellationObserved"] = true.into();
                        }
                        result["ok"] = json!(false);
                        result["error"] = json!({"kind":"verify","message":"Verification failed"});
                    }
                }
                let (after, partial_after) = evidence(cwd);
                let changed: std::collections::BTreeSet<_> = before
                    .keys()
                    .chain(after.keys())
                    .filter(|k| before.get(*k) != after.get(*k))
                    .map(|p| p.to_string_lossy().replace('\\', "/"))
                    .collect();
                let partial = partial || partial_after;
                let push_detected =
                    upstream.is_some() && upstream != git_ref(cwd, &["rev-parse", "@{upstream}"]);
                let stage_changed = request.get("stage").is_some()
                    && (head != git_ref(cwd, &["rev-parse", "HEAD"])
                        || branch != git_ref(cwd, &["symbolic-ref", "--quiet", "HEAD"]));
                let summary = json!({"changedFiles":changed,"changedDuringRun":changed,"incomplete":partial,"pushDetected":push_detected,"branchChanged":stage_changed});
                if stage_changed || (push_detected && cfg["policy"]["noPush"] != false) {
                    result["ok"] = json!(false);
                    result["error"] = json!({"kind":"policy","message":if stage_changed{"Stage changed HEAD or branch"}else{"Upstream changed during run"}});
                }
                if mode == "read" && !changed.is_empty() {
                    result["ok"] = json!(false);
                    result["error"] =
                        json!({"kind":"permission","message":"Workspace changed during read"});
                }
                if mode == "read" && partial {
                    result["ok"] = json!(false);
                    result["error"] = json!({"kind":"policy","message":"Read-only workspace evidence incomplete"});
                }
                let ok = result["ok"] == true;
                let error_kind = result["error"]["kind"].as_str().unwrap_or("task");
                let fallback_decision = if ok {
                    None
                } else {
                    let used = run["autoFallback"]["used"].as_u64().unwrap_or(0);
                    Some(crate::auto_fallback::evaluate(
                        &crate::auto_fallback::FallbackInput {
                            request: &request,
                            adapter: a,
                            error_kind,
                            process_stopped: !out.cancelled && !dir.join("stop-requested").is_dir(),
                            output_complete: !out.truncated,
                            evidence_clean: changed.is_empty()
                                && !partial
                                && !push_detected
                                && !stage_changed,
                            no_access_block: denial_error.is_none()
                                && !has_needs_access(&result)
                                && !matches!(
                                    error_kind,
                                    "permission_denied" | "permission" | "needs_access"
                                ),
                            used,
                            remaining_candidates: &remaining_candidates,
                        },
                    ))
                };
                let fallback_allowed = fallback_decision
                    .as_ref()
                    .is_some_and(|decision| decision["allowed"] == true);
                let attempt_fallback = fallback_decision.as_ref().map_or(Value::Null, |decision| {
                    json!({"allowed":decision["allowed"],"reason":decision["reason"],"gates":decision["gates"]})
                });
                let attempt = json!({"index":count,"adapter":id,"model":model,"status":if ok{"ok"}else{"failed"},
                    "timeoutSec":timeout,"durationMs":start.elapsed().as_millis(),"result":result,"error":result["error"],"verify":checks,"evidence":summary,"fallback":attempt_fallback});
                run["attempts"].as_array_mut().unwrap().push(attempt);
                run["evidence"] = json!({"summary":summary});
                run["updatedAt"] = json!(now());
                run["error"] = result["error"].clone();
                if fallback_allowed {
                    let decision = fallback_decision.as_ref().unwrap();
                    pending_fallback = Some(json!({
                        "from": {"attempt":count,"adapter":id,"model":model,"kind":error_kind},
                        "reason": decision["reason"],
                        "gates": decision["gates"],
                    }));
                }
                save(dir, run)?;
                if mode == "write" {
                    fs::remove_file(&recovery).map_err(|e| e.to_string())?;
                }
                let row = json!({"runId":run["id"],"adapter":id,"model":model,"at":now(),"ok":ok,"mode":mode,"cost":result["cost"],"usage":result["usage"]});
                let mut ledger = fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(self.home.join("ledger.jsonl"))
                    .map_err(|e| e.to_string())?;
                ledger
                    .write_all(format!("{row}\n").as_bytes())
                    .map_err(|e| e.to_string())?;
                let kind = result["error"]["kind"].as_str().unwrap_or("task");
                storage::update(&self.home, "state", |s| {
                    if s.is_null() {
                        *s = json!({"version":1,"adapters":{}})
                    }
                    if !s["adapters"].is_null() && !s["adapters"].is_object() {
                        return Err("Invalid adapter state".into());
                    }
                    let state = &mut s["adapters"][id];
                    if !state.is_object() {
                        *state = json!({})
                    }
                    state["lastError"] = result["error"].clone();
                    let minutes = if ok {
                        0
                    } else {
                        cfg["policy"]["cooldownMinutes"][kind]
                            .as_i64()
                            .unwrap_or(0)
                            .clamp(0, 525600)
                    };
                    state["cooldownKind"] = if minutes > 0 {
                        json!(kind)
                    } else {
                        Value::Null
                    };
                    state["cooldownUntil"] = if minutes > 0 {
                        json!((Utc::now() + chrono::Duration::minutes(minutes)).to_rfc3339())
                    } else {
                        Value::Null
                    };
                    if ok || kind == "quota" {
                        state["quota"] =
                            json!({"status":if ok{"ok"}else{"exhausted"},"observedAt":now()})
                    }
                    s["updatedAt"] = json!(now());
                    Ok(())
                })?;
                if ok {
                    result["adapter"] = json!(id);
                    result["model"] = json!(model);
                    result["changedFiles"] = json!(changed);
                    result["fallbackUsed"] = run["autoFallback"]["used"].clone();
                    run["result"] = result;
                    return Ok(());
                }
                if fallback_allowed {
                    run["updatedAt"] = json!(now());
                    continue 'candidates;
                }
                save(dir, run)?;
                return Err("Automatic fallback stopped after a launched attempt failed".into());
            }
        }
        Err("No available agent completed the task".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn denied(path: Option<&Path>, tool: &str) -> Value {
        let path = path.map_or(Value::Null, |path| json!(path.to_string_lossy()));
        json!({"meta":{"permissionDenials":{"count":1,"items":[{"tool":tool,"path":path,
            "reason":"denied","reasonType":"permission"}]}}})
    }

    #[test]
    fn needs_access_markers_are_detected_in_text_and_error_message() {
        assert!(has_needs_access(
            &json!({"text":"NEEDS_ACCESS: C:/required/file"})
        ));
        assert!(has_needs_access(
            &json!({"text":"notes\n  needs_access: /tmp/secret"})
        ));
        assert!(has_needs_access(
            &json!({"error":{"message":"failed: NEEDS_ACCESS: D:/data/x"}})
        ));
        assert!(!has_needs_access(&json!({"text":"no explicit request"})));
        assert!(!has_needs_access(&json!({"text":"NEEDS_ACCESS:   "})));
    }

    #[test]
    fn denial_verdict_matches_read_and_authorized_write_rules() {
        let cwd = std::env::temp_dir();
        let inside = cwd.join("relay-locked.txt");
        let outside = if cfg!(windows) {
            PathBuf::from(r"C:\relay-outside\locked.txt")
        } else {
            PathBuf::from("/relay-outside/locked.txt")
        };
        let read = json!({"mode":"read","readRoots":[]});
        let write = json!({"mode":"write","readRoots":[]});
        let verdict = denial_verdict(&read, &denied(Some(&inside), "Read"), &cwd).unwrap();
        assert_eq!(verdict["kind"], "permission_denied");
        assert_eq!(verdict["paths"][0], inside.to_string_lossy().as_ref());
        assert!(verdict["message"].as_str().unwrap().contains("Read: "));
        assert!(denial_verdict(&write, &denied(Some(&inside), "Read"), &cwd).is_some());
        assert!(denial_verdict(&write, &denied(Some(&outside), "Read"), &cwd).is_none());
        let extra = std::env::temp_dir().join("relay-extra-root");
        let with_root = json!({"mode":"write","readRoots":[extra.to_string_lossy()]});
        let allowed = extra.join("file.txt");
        assert!(denial_verdict(&with_root, &denied(Some(&allowed), "Read"), &cwd).is_some());
        assert!(denial_verdict(&write, &denied(None, "Bash"), &cwd).is_some());
        assert!(denial_verdict(
            &read,
            &json!({"meta":{"permissionDenials":{"count":0,"items":[]}}}),
            &cwd
        )
        .is_none());
    }
}
