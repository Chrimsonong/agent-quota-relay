use crate::config;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
};

struct OwnedFile(PathBuf);
impl Drop for OwnedFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

pub fn read(path: &Path) -> Result<Option<Value>, String> {
    match fs::read(path) {
        Ok(data) => serde_json::from_slice(&data)
            .map(Some)
            .map_err(|_| "Invalid JSON".into()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

pub fn revision(raw: &Value) -> String {
    format!("{:x}", Sha256::digest(raw.to_string().as_bytes()))
}

pub fn update<T>(
    home: &Path,
    key: &str,
    change: impl FnOnce(&mut Value) -> Result<T, String>,
) -> Result<T, String> {
    update_file(
        &home.join(format!("{key}.json")),
        &home.join(format!("{key}.lock")),
        change,
    )
}

pub fn update_file<T>(
    path: &Path,
    lock: &Path,
    change: impl FnOnce(&mut Value) -> Result<T, String>,
) -> Result<T, String> {
    let home = path.parent().ok_or("Missing parent")?;
    let key = path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or("Invalid path")?;
    fs::create_dir_all(home).map_err(|e| e.to_string())?;
    let mut owner = File::create_new(&lock).map_err(|e| format!("{key} lock unavailable: {e}"))?;
    let _lock = OwnedFile(lock.to_owned());
    writeln!(owner, "{}", json!({"pid":std::process::id(),"label":key}))
        .map_err(|e| e.to_string())?;
    drop(owner);
    let mut raw = match read(&path)? {
        Some(v) if !v.is_object() => return Err("Expected JSON object".into()),
        v => v.unwrap_or(Value::Null),
    };
    let result = change(&mut raw)?;
    let tmp = home.join(format!(".{key}.{}.tmp", std::process::id()));
    let mut output = File::create_new(&tmp).map_err(|e| e.to_string())?;
    let _tmp = OwnedFile(tmp.clone());
    writeln!(output, "{raw:#}")
        .and_then(|_| output.sync_all())
        .map_err(|e| e.to_string())?;
    drop(output);
    fs::rename(tmp, path).map_err(|e| e.to_string())?;
    Ok(result)
}

fn models(list: &Value) -> Result<Value, String> {
    let items = list
        .as_array()
        .filter(|a| (1..=20).contains(&a.len()))
        .ok_or("Provide 1–20 models")?;
    let mut result = Vec::new();
    for item in items {
        let s = item.as_str().ok_or("Invalid model")?;
        let name = s.trim();
        if name.is_empty()
            || name.starts_with('-')
            || s.encode_utf16().count() > 256
            || s.chars().any(|c| c.is_ascii_control())
        {
            return Err("Invalid model".into());
        }
        if !result.contains(&name) {
            result.push(name)
        }
    }
    Ok(json!(result))
}

pub fn configure(home: &Path, args: &Value) -> Result<Value, String> {
    update(home, "config", |raw| {
        if let Some(expected) = args.get("revision") {
            if expected != &json!(revision(raw)) {
                return Err("Settings changed in another session".into());
            }
        }
        if raw.is_null() {
            *raw = json!({"version":2})
        }
        config::validate(raw)?;
        *raw = config::migrate(raw);
        let reg = crate::registry::load(&crate::registry::path())?;
        let cfg = config::effective_config(Some(raw), Some(&reg))?;
        let mode = match args.get("mode") {
            None => None,
            Some(v) if v == "read" || v == "write" => v.as_str(),
            _ => return Err("Choose read or write mode".into()),
        };
        match args["action"].as_str() {
            Some("set_models") => {
                let id = args["adapter"].as_str().ok_or("Missing adapter")?;
                let mode = mode.ok_or("Missing mode")?;
                if !config::agent_ids(&cfg).iter().any(|i| i == id) {
                    return Err("Unknown adapter".into());
                }
                let selected = models(&args["models"])?;
                if !raw["adapters"][id]["models"].is_null()
                    && !raw["adapters"][id]["models"].is_object()
                {
                    return Err("Invalid models".into());
                }
                raw["adapters"][id]["models"][mode] = selected.clone();
                Ok(json!({"ok":true,"adapter":id,"mode":mode,"models":selected}))
            }
            Some("set_order") => {
                if !args["order"].is_array() {
                    return Err("Expected order array".into());
                }
                let order = json!(config::normalize_order(&args["order"], &cfg));
                if let Some(mode) = mode {
                    raw["routing"][mode] = order.clone()
                } else {
                    raw["order"] = order.clone();
                    for m in ["read", "write"] {
                        raw["routing"][m] = order.clone()
                    }
                }
                Ok(json!({"ok":true,"order":order,"mode":mode}))
            }
            _ => Err("Unknown config action".into()),
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn lock_and_revision_conflict_preserve_original() {
        let dir = std::env::temp_dir().join(format!(
            "relay-storage-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("config.json");
        fs::write(&path, r#"{"custom":"保留","version":2}"#).unwrap();
        let args = json!({"revision":revision(&read(&path).unwrap().unwrap()),"action":"set_models","adapter":"trae","mode":"read","models":[" m ","m"]});
        assert!(update(&dir, "config", |_| {
            assert!(configure(&dir, &args).is_err());
            Err::<(), _>("abort".into())
        })
        .is_err());
        assert_eq!(configure(&dir, &args).unwrap()["models"], json!(["m"]));
        let saved = fs::read(&path).unwrap();
        assert!(configure(&dir, &args).is_err());
        assert_eq!(fs::read(&path).unwrap(), saved);
        assert_eq!(read(&path).unwrap().unwrap()["custom"], "保留");
        fs::remove_file(path).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}

pub fn settings(home: &Path, payload: &Value) -> Result<Value, String> {
    update(home, "config", |raw| {
        if payload["revision"] != revision(raw) {
            return Err("conflict".into());
        }
        let settings = &payload["settings"];
        if !settings["lowQuotaStages"].is_boolean() {
            return Err("Expected lowQuotaStages".into());
        }
        if raw.is_null() {
            *raw = json!({"version":2})
        }
        config::validate(raw)?;
        *raw = config::migrate(raw);
        let reg = crate::registry::load(&crate::registry::path())?;
        let cfg = config::effective_config(Some(raw), Some(&reg))?;
        let ids = config::agent_ids(&cfg);
        for mode in ["read", "write"] {
            let route = &settings["routing"][mode];
            if route != &json!(config::normalize_order(route, &cfg)) {
                return Err("Invalid priority order".into());
            }
            raw["routing"][mode] = route.clone();
            for id in &ids {
                let selected = &settings["models"][id][mode];
                if selected != &cfg["adapters"][id]["models"][mode] {
                    let current = &raw["adapters"][id]["models"];
                    if !current.is_null() && !current.is_object() {
                        return Err("Invalid models".into());
                    }
                    raw["adapters"][id]["models"][mode] = models(selected)?;
                }
            }
        }
        raw["preferences"]["lowQuotaStages"] = settings["lowQuotaStages"].clone();
        raw.as_object_mut().unwrap().remove("quota");
        Ok(json!({"revision":revision(raw),"settings":settings}))
    })
}
