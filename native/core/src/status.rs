use crate::{config, storage, Relay};
use chrono::{DateTime, Utc};
use serde_json::{json, Value};
use std::{env, fs, path::PathBuf};

pub(crate) fn locate(id: &str, a: &Value) -> Option<PathBuf> {
    let path = |file: &str| {
        env::split_paths(&env::var_os("PATH").unwrap_or_default())
            .filter(|dir| dir.is_absolute())
            .map(|dir| dir.join(file))
            .find(|p| p.is_file())
    };
    if let Some(cmd) = a["command"][0].as_str().or_else(|| a["bin"].as_str()) {
        let p = PathBuf::from(cmd);
        if p.is_absolute() {
            return p.is_file().then_some(p);
        }
        return path(cmd).or_else(|| path(&format!("{cmd}.exe")));
    }
    let (key, base, file, exe) = match id {
        "opencode" => (
            "OPENCODE_BIN",
            "APPDATA",
            "npm/node_modules/@opencode/cli/bin/opencode.exe",
            "opencode.exe",
        ),
        "codebuddy" => (
            "CODEBUDDY_CLI_JS",
            "APPDATA",
            "npm/node_modules/@tencent-ai/codebuddy-code/bin/codebuddy",
            "codebuddy.exe",
        ),
        "trae" => (
            "TRAECLI_BIN",
            "LOCALAPPDATA",
            "Programs/TraeCLI/bin/traex.exe",
            "traex.exe",
        ),
        "qoder" => (
            "QODERCLI_CN_BIN",
            "USERPROFILE",
            ".qoder-cn/bin/qoderclicn/qoderclicn.exe",
            "qoderclicn.exe",
        ),
        "copilot" => (
            "COPILOT_CLI_JS",
            "APPDATA",
            "npm/node_modules/@github/copilot/npm-loader.js",
            "copilot.exe",
        ),
        _ => return None,
    };
    let known = env::var_os(base).map(|s| PathBuf::from(s).join(file));
    let alt = match id {
        "codebuddy" => known.as_ref().map(|p| p.with_extension("js")),
        "copilot" => known
            .as_ref()
            .and_then(|p| p.parent())
            .map(|p| p.join("dist/index.js")),
        "trae" => env::var_os("TRAEX_BIN").map(PathBuf::from),
        _ => None,
    };
    [env::var_os(key).map(PathBuf::from), known, alt]
        .into_iter()
        .flatten()
        .find(|p| p.is_absolute() && p.is_file())
        .or_else(|| path(exe))
}

fn ms(v: &Value) -> Option<i64> {
    Some(
        DateTime::parse_from_rfc3339(v.as_str()?)
            .ok()?
            .timestamp_millis(),
    )
}

fn observation(s: &Value, now: i64) -> (Value, &'static str) {
    let cooldown = if ms(&s["cooldownUntil"]).is_some_and(|t| t > now) {
        json!({"until":s["cooldownUntil"],"kind":s["cooldownKind"]})
    } else {
        Value::Null
    };
    let q = &s["quota"];
    let active = ms(&q["resetAt"]).map_or_else(
        || ms(&q["observedAt"]).is_some_and(|t| now.saturating_sub(t) < 86400000),
        |t| t > now,
    );
    let quota = if cooldown["kind"] == "quota" || (q["status"] == "exhausted" && active) {
        "exhausted"
    } else {
        "unknown"
    };
    (cooldown, quota)
}

impl Relay {
    pub(crate) fn refresh_static(&self, cfg: &Value, id: &str) -> Result<(), String> {
        let adapter = &cfg["adapters"][id];
        if config::adapter_exclusion(cfg, id, self.host.as_deref(), false).is_some()
            || locate(id, adapter).is_none()
        {
            return Ok(());
        }
        let dir = env::temp_dir().join(format!(
            "relay-static-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap()
        ));
        fs::create_dir(&dir).map_err(|e| e.to_string())?;
        let run = |suffix: &[&str]| -> Result<crate::process::Output, String> {
            let mut args = adapter["command"]
                .as_array()
                .map(|v| {
                    v.iter()
                        .skip(1)
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            args.extend(suffix.iter().map(|s| s.to_string()));
            let inv = crate::adapters::resolve_program(cfg, id, args, None)?;
            crate::process::execute(
                inv,
                &dir,
                &dir,
                cfg["probe"]["versionTimeoutSec"]
                    .as_f64()
                    .unwrap_or(20.)
                    .clamp(1., 60.),
                32768,
            )
        };
        let outcome = (|| {
            let version = run(&["--version"])?;
            let text = format!("{}\n{}", version.stdout, version.stderr);
            let release = regex::Regex::new(r"\d+\.\d+\.\d+(?:[-+][^\s]+)?").unwrap();
            let mut data = json!({"version":release.find(&text).map(|m|m.as_str()),"supported":version.code==0&&!version.timed_out&&!version.truncated,"auth":"unknown"});
            if adapter["transport"] == "acp" && id == "opencode" && data["supported"] == true {
                data["supported"] = json!(run(&["acp", "--help"])
                    .is_ok_and(|o| o.code == 0 && !o.timed_out && !o.truncated));
            }
            if id == "qoder" || id == "trae" {
                let args: &[&str] = if id == "qoder" {
                    &["status"]
                } else {
                    &["login", "status"]
                };
                if let Ok(status) = run(args) {
                    let text = format!("{}\n{}", status.stdout, status.stderr);
                    let lower = text.to_lowercase();
                    let denied = lower.contains("not logged in")
                        || lower.contains("not authenticated")
                        || text.contains("未登录");
                    let confirmed = if id == "qoder" {
                        regex::Regex::new(r"(?im)^\s*Username:\s*\S+")
                            .unwrap()
                            .is_match(&text)
                    } else {
                        lower.contains("logged in")
                            || lower.contains("authenticated")
                            || text.contains("已登录")
                    };
                    data["auth"] = json!(if denied {
                        "missing"
                    } else if status.code == 0 && confirmed {
                        "ok"
                    } else {
                        "unknown"
                    });
                }
            }
            Ok::<_, String>(data)
        })();
        let _ = fs::remove_dir_all(&dir);
        let data =
            outcome.unwrap_or_else(|_| json!({"supported":false,"version":null,"auth":"unknown"}));
        storage::update(&self.home, "state", |state| {
            if state.is_null() {
                *state = json!({"version":1,"adapters":{}})
            }
            if !state["adapters"].is_null() && !state["adapters"].is_object() {
                return Err("Invalid adapter state".into());
            }
            let item = &mut state["adapters"][id];
            if !item.is_object() {
                *item = json!({})
            }
            item["staticCache"] = json!({"at":Utc::now().to_rfc3339(),"transport":adapter["transport"].as_str().unwrap_or("cli"),"fingerprint":storage::revision(adapter),"data":data});
            Ok(())
        })
    }

    pub fn observed_status(&self, cfg: &Value, args: &Value) -> Result<Value, String> {
        if args["refresh"] == true {
            return self.status(cfg, args);
        }
        let mut cached = args.clone();
        if cached.is_null() {
            cached = json!({})
        }
        cached["live"] = false.into();
        let snapshot = self.status(cfg, &cached)?;
        if let Some(id) = args["adapter"].as_str() {
            if !config::agent_ids(cfg).iter().any(|value| value == id) {
                return Err("Unknown agent".into());
            }
        }
        for item in snapshot["adapters"].as_array().unwrap() {
            let id = item["id"].as_str().unwrap();
            if args["adapter"]
                .as_str()
                .is_some_and(|selected| selected != id)
                || item["cacheHit"] == true
                || item["disabled"] == true
                || item["currentHost"] == true
                || item["installed"] != true
            {
                continue;
            }
            self.refresh_static(cfg, id)?;
        }
        self.status(cfg, args)
    }

    pub fn status(&self, cfg: &Value, args: &Value) -> Result<Value, String> {
        if args["refresh"] == true && args["live"] != true {
            let order = config::normalize_order(args.get("order").unwrap_or(&cfg["order"]), cfg);
            if let Some(id) = args["adapter"].as_str() {
                if !order.iter().any(|a| a == id) {
                    return Err("Unknown agent".into());
                }
                self.refresh_static(cfg, id)?;
            } else {
                for id in &order {
                    self.refresh_static(cfg, id)?;
                }
            }
            let mut cached = args.clone();
            cached["refresh"] = false.into();
            return self.status(cfg, &cached);
        }
        if args["live"] == true {
            let mut cached = args.clone();
            cached["live"] = json!(false);
            let mut view = self.status(cfg, &cached)?;
            if let Some(id) = args.get("adapter") {
                if !config::agent_ids(cfg).iter().any(|s| id == s) {
                    return Err("Unknown adapter".into());
                }
            }
            let mut probes = json!({});
            for a in view["adapters"].as_array().unwrap() {
                if args.get("adapter").is_some_and(|v| v != &a["id"])
                    || a["installed"] != true
                    || a["disabled"] == true
                    || a["currentHost"] == true
                {
                    continue;
                }
                let id = a["id"].as_str().unwrap();
                probes[id] = if a["quotaStatus"] == "exhausted" && args["refresh"] != true {
                    json!({"skipped":true,"ok":false})
                } else {
                    self.probe(id)?
                };
            }
            view = self.status(cfg, &cached)?;
            for a in view["adapters"].as_array_mut().unwrap() {
                let live = probes[a["id"].as_str().unwrap()].clone();
                a["live"] = live;
            }
            return Ok(view);
        }
        let state = storage::read(&self.home.join("state.json"))?.unwrap_or_default();
        let now = Utc::now();
        let order = config::normalize_order(args.get("order").unwrap_or(&cfg["order"]), cfg);
        let mut items = Vec::new();
        let mut ready = Vec::new();
        let mut blocked = Vec::new();
        for id in &order {
            let a = &cfg["adapters"][id];
            let s = &state["adapters"][id];
            let (cooldown, quota) = observation(s, now.timestamp_millis());
            let cache = &s["staticCache"];
            let transport = a["transport"].as_str().unwrap_or("cli");
            let fresh = args["refresh"] != true
                && cache["transport"] == transport
                && cache["fingerprint"] == storage::revision(a)
                && ms(&cache["at"]).is_some_and(|t| {
                    (0..cfg["probe"]["ttlMs"].as_i64().unwrap_or(300000))
                        .contains(&now.timestamp_millis().saturating_sub(t))
                });
            let auth = if cooldown["kind"] == "auth" {
                "missing"
            } else if fresh {
                cache["data"]["auth"].as_str().unwrap_or("unknown")
            } else {
                "unknown"
            };
            let installed = locate(id, a).is_some();
            let current = self.host.as_deref() == Some(a["hostId"].as_str().unwrap_or(id));
            let reason = if current {
                "current host"
            } else if a["enabled"] == false {
                "disabled"
            } else if !installed {
                "not installed"
            } else if !cooldown.is_null() {
                "cooldown"
            } else if auth == "missing" {
                "not authenticated"
            } else if quota == "exhausted" {
                "quota exhausted"
            } else if fresh && cache["data"]["supported"] == false {
                "unsupported"
            } else {
                ""
            };
            if reason.is_empty() {
                ready.push(id)
            } else {
                blocked.push(json!({"id":id,"reason":reason}))
            }
            items.push(json!({"id":id,"order":items.len()+1,"label":a["label"].as_str().unwrap_or(id),
                "currentHost":current,"installed":installed,"disabled":a["enabled"]==false,
                "transport":transport,"capabilities":a["capabilities"],"permissions":a["permissions"],
                "ready":reason.is_empty(),"cacheHit":fresh,"auth":auth,"cooldown":cooldown,"version":if fresh{cache["data"]["version"].clone()}else{Value::Null},"supported":!fresh||cache["data"]["supported"]!=false,
                "quota":{"status":quota},"quotaStatus":quota,"lastError":s["lastError"]["kind"].as_str().map(|k|json!({"kind":k}))}));
        }
        Ok(
            json!({"generatedAt":now.to_rfc3339(),"host":self.host,"order":order,"routing":cfg["routing"],
            "preferences":cfg["preferences"],"adapters":items,"summary":{"ready":ready,"blocked":blocked}}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exhausted_expires_to_unknown() {
        let state = json!({"quota":{"status":"exhausted","observedAt":"2026-12-18T00:00:00Z"}});
        let t = ms(&state["quota"]["observedAt"]).unwrap();
        assert_eq!(observation(&state, t).1, "exhausted");
        assert_eq!(observation(&state, t + 86400000).1, "unknown");
    }
}
