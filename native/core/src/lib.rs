mod acp;
mod adapters;
mod auto_fallback;
pub mod config;
pub mod control;
pub mod http_console;
pub mod mcp;
pub mod process;
pub mod recommendations;
pub mod registry;
pub mod rewards;
mod runner;
mod status;
pub mod storage;

use serde_json::{json, Value};
use std::{env, fs, path::PathBuf};

pub struct Relay {
    pub home: PathBuf,
    pub host: Option<String>,
}

impl Relay {
    pub fn from_env() -> Self {
        let var = |k: &str| env::var(k).ok().filter(|s| !s.trim().is_empty());
        let user = PathBuf::from(
            var("USERPROFILE")
                .or_else(|| var("HOME"))
                .expect("User directory"),
        );
        let home = config::bridge_home(
            &user,
            var("CODEX_HOME").map(PathBuf::from).as_deref(),
            var("AGENT_BRIDGE_HOME").map(PathBuf::from).as_deref(),
        )
        .expect("Bridge home");
        let host = config::host_for_home(&home, &user, var("AGENT_BRIDGE_HOST").as_deref());
        Self { home, host }
    }

    pub fn config(&self) -> Result<Value, String> {
        let path = registry::path();
        let reg = registry::load(&path)?;
        let mut cfg = config::load_with_registry(&self.home, &reg)?;
        cfg["registry"]["path"] = json!(path);
        cfg["registry"]["revision"] = json!(storage::revision(&reg));
        Ok(cfg)
    }

    pub fn call(&self, name: &str, args: &Value) -> Result<Value, String> {
        if name == "bridge_run" {
            return self.start(args);
        }
        if name == "bridge_cancel" {
            return self.cancel(args["run_id"].as_str().ok_or("Missing run_id")?);
        }
        if matches!(name, "bridge_report" | "bridge_wait") {
            if name == "bridge_wait" && args.get("run_id").is_none() {
                return Err("Missing run_id".into());
            }
            let id = match args.get("run_id") {
                Some(v) => v.as_str().ok_or("Invalid run_id.")?.to_owned(),
                None => {
                    let state: Value = serde_json::from_slice(
                        &fs::read(self.home.join("state.json")).map_err(|_| "No runs yet.")?,
                    )
                    .map_err(|_| "Invalid state")?;
                    state["lastRunId"]
                        .as_str()
                        .ok_or("No runs yet.")?
                        .to_owned()
                }
            };
            let r = if name == "bridge_wait" {
                self.wait(&id, args["wait_seconds"].as_f64().unwrap_or(30.))?
            } else {
                self.run(&id)?
            };
            let auto = &r["autoFallback"];
            let auto_summary = if auto.is_object() {
                json!({
                    "enabled": auto["enabled"] == true,
                    "max": auto["max"],
                    "used": auto["used"].as_u64().unwrap_or(0),
                    "events": auto["events"].as_array().map(|events| events.iter().map(|event| json!({
                        "at": event["at"],
                        "from": event["from"],
                        "to": event["to"],
                        "reason": event["reason"],
                    })).collect::<Vec<_>>()).unwrap_or_default(),
                })
            } else {
                Value::Null
            };
            return Ok(
                json!({"run_id":id,"status":r["status"],"mode":r["request"]["mode"],"cwd":r["request"]["cwd"],
                "attempts":r["attempts"],"progress":r["progress"],"error":r["error"],"stop":r["stop"],
                "auto_fallback":auto_summary,
                "changed_files":r["evidence"]["summary"]["changedFiles"],"report":r["result"]["text"],"full":r}),
            );
        }
        let mut cfg = self.config()?;
        match name {
            "bridge_status" => self.observed_status(&cfg, args),
            "bridge_config" if args.get("action").is_none() || args["action"] == "get" => {
                cfg["host"] = json!(self.host);
                cfg["bridgeHome"] = json!(self.home);
                Ok(cfg)
            }
            "bridge_config" => storage::configure(&self.home, args),
            "bridge_agents" => {
                let mut agents = Vec::new();
                for (id, a) in cfg["adapters"].as_object().ok_or("Missing adapters")? {
                    if args.get("adapter").is_some_and(|v| v != id) {
                        continue;
                    }
                    agents.push(json!({
                        "id":id,"label":a["label"].as_str().unwrap_or(id),
                        "enabled":a["enabled"]!=false,"transport":if a["transport"]=="acp"{"acp"}else{"cli"},
                        "capabilities":a.get("capabilities").cloned().unwrap_or(json!({"read":true,"write":true})),
                        "permissions":a["permissions"].as_str().unwrap_or("agent-managed"),
                        "models":a["models"],"source":a["source"].as_str().unwrap_or("builtin"),"hostId":a["hostId"]
                    }))
                }
                if agents.is_empty() {
                    return Err("Unknown agent".into());
                }
                Ok(json!({"host":self.host,"registry":cfg["registry"],"agents":agents}))
            }
            _ => Err(format!("Unsupported operation: {name}")),
        }
    }
}
