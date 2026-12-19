use crate::{storage, Relay};
use chrono::{DateTime, Utc};
use serde_json::{json, Value};
use std::{
    fs,
    io::ErrorKind,
    path::PathBuf,
    time::{Duration, Instant},
};

pub fn terminal(run: &Value) -> bool {
    matches!(
        run["status"].as_str(),
        Some("succeeded" | "failed" | "interrupted" | "cancelled")
    )
}

fn marker(dir: &std::path::Path) -> Result<Option<String>, String> {
    match fs::symlink_metadata(dir.join("stop-requested")) {
        Ok(m) if m.is_dir() && !m.is_symlink() => Ok(Some(
            DateTime::<Utc>::from(m.modified().map_err(|e| e.to_string())?).to_rfc3339(),
        )),
        Ok(_) => Err("Invalid stop marker".into()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

impl Relay {
    pub(crate) fn run_dir(&self, id: &str) -> Result<PathBuf, String> {
        if id.len() > 120
            || !id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return Err("Invalid run_id.".into());
        }
        let home = self.home.canonicalize().map_err(|_| "No runs yet.")?;
        let dir = home.join("runs").join(id);
        let file = dir.join("run.json");
        if file.canonicalize().map_err(|_| "Run not found.")? != file {
            return Err("Invalid run path".into());
        }
        Ok(dir)
    }
    pub fn run(&self, id: &str) -> Result<Value, String> {
        let dir = self.run_dir(id)?;
        let mut run = storage::read(&dir.join("run.json"))?.ok_or("Run not found.")?;
        if run["id"] != id {
            return Err("Run id mismatch".into());
        }
        let spawn = dir.join("spawn.json");
        let pid = run["workerPid"].as_u64().or_else(|| {
            if spawn.canonicalize().ok().as_deref() != Some(spawn.as_path()) {
                return None;
            }
            storage::read(&spawn).ok().flatten()?.get("pid")?.as_u64()
        });
        if !terminal(&run)
            && pid
                .and_then(|p| u32::try_from(p).ok())
                .is_some_and(crate::process::definitely_exited)
        {
            run["status"] = json!("interrupted");
            run["error"] = json!({"kind":"workspace_recovery","message":"Worker exited without a terminal receipt; inspect workspace and recovery marker"});
            run["stop"] = json!({"state":"unconfirmed"});
        }
        if run["controlVersion"] == 1 && !terminal(&run) {
            let progress = dir.join("progress.json");
            run["progress"] = if progress.canonicalize().is_ok_and(|p| p == progress) {
                storage::read(&progress).ok().flatten().unwrap_or_default()
            } else {
                Value::Null
            };
            run["stop"] = marker(&dir)?
                .map(|at| json!({"requestedAt":at,"state":"requested"}))
                .unwrap_or_default();
        }
        Ok(run)
    }
    pub fn cancel(&self, id: &str) -> Result<Value, String> {
        let dir = self.run_dir(id)?;
        let run = self.run(id)?;
        let supported = run["controlVersion"] == 1;
        let mut result =
            json!({"id":id,"status":run["status"],"requested":false,"supported":supported});
        if supported && !terminal(&run) {
            if let Err(e) = fs::create_dir(dir.join("stop-requested")) {
                if e.kind() != ErrorKind::AlreadyExists {
                    return Err(e.to_string());
                }
            }
            result["requestedAt"] = marker(&dir)?.ok_or("Missing stop marker")?.into();
            result["requested"] = true.into();
        }
        Ok(result)
    }
    pub fn wait(&self, id: &str, seconds: f64) -> Result<Value, String> {
        let deadline = Instant::now() + Duration::from_secs_f64(seconds.clamp(0., 90.));
        loop {
            let run = self.run(id)?;
            let left = deadline.saturating_duration_since(Instant::now());
            if terminal(&run) || left.is_zero() {
                return Ok(run);
            }
            std::thread::sleep(left.min(Duration::from_millis(250)));
        }
    }
}
