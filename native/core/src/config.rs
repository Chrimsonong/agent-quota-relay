use serde_json::{json, Value};
use std::{
    fs,
    io::ErrorKind,
    path::{Component, Path, PathBuf},
};

pub const ADAPTER_IDS: [&str; 5] = ["opencode", "qoder", "codebuddy", "copilot", "trae"];

pub fn defaults() -> Value {
    json!({
        "version": 2,
        "preferences": { "lowQuotaStages": false },
        "order": ADAPTER_IDS,
        "routing": { "write": ADAPTER_IDS, "read": ADAPTER_IDS },
        "probe": {
            "ttlMs": 300000,
            "versionTimeoutSec": 20,
            "authTimeoutSec": 25,
            "liveTimeoutSec": 120
        },
        "policy": {
            "maxAttempts": 4,
            "timeoutSec": 900,
            "verifyTimeoutSec": 300,
            "autoFallback": false,
            "maxAutoFallbacks": 1,
            "maxPromptChars": 120000,
            "maxOutputBytes": 8388608,
            "cooldownMinutes": {
                "auth": 120,
                "quota": 60,
                "env": 15,
                "transient": 5,
                "timeout": 10,
                "verify": 0
            },
            "noPush": true,
            "includeFailureContext": true
        },
        "adapters": {
            "opencode": {
                "enabled": true,
                "transport": "cli",
                "hostId": "opencode",
                "capabilities": { "read": false, "write": true, "readIsolation": "none" },
                "acp": {
                    "protocolVersion": 1,
                    "modelOptionId": "model",
                    "effortOptionId": "effort",
                    "modeOptionId": "mode",
                    "modeValue": "executor"
                },
                "models": {
                    "write": ["opencodego/glm-5.3#high"],
                    "read": ["opencodego/glm-5.3#high"],
                    "smoke": ["opencodego/glm-5.3#high"]
                }
            },
            "qoder": {
                "enabled": true,
                "capabilities": { "read": true, "write": true, "readIsolation": "prompt" },
                "models": { "write": ["Auto"], "read": ["Fast"], "smoke": ["Fast"] }
            },
            "codebuddy": {
                "enabled": true,
                "capabilities": { "read": true, "write": true, "readIsolation": "prompt" },
                "models": {
                    "write": ["glm-5.3-flash", "hy4flash-free"],
                    "read": ["glm-5.3-flash"],
                    "smoke": ["glm-5.3-flash"]
                }
            },
            "copilot": {
                "enabled": true,
                "capabilities": { "read": true, "write": true, "readIsolation": "prompt" },
                "models": { "write": ["auto"], "read": ["auto"], "smoke": ["auto"] },
                "maxAiCredits": 30
            },
            "trae": {
                "enabled": true,
                "capabilities": { "read": true, "write": true, "readIsolation": "sandbox" },
                "models": {
                    "write": ["glm-5.3-flash"],
                    "read": ["glm-5.3-flash"],
                    "smoke": ["glm-5.3-flash"]
                }
            }
        }
    })
}

pub fn deep_merge(base: &mut Value, overrides: &Value) {
    if let (Some(base), Some(overrides)) = (base.as_object_mut(), overrides.as_object()) {
        for (key, value) in overrides {
            if matches!(key.as_str(), "__proto__" | "constructor" | "prototype") {
                continue;
            }
            if let Some(existing) = base.get_mut(key) {
                deep_merge(existing, value);
            } else {
                base.insert(key.clone(), value.clone());
            }
        }
    } else {
        *base = overrides.clone();
    }
}

fn string_number(value: &str) -> Option<f64> {
    let value = value.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    let radix = match value.get(..2) {
        Some("0x" | "0X") => Some(16),
        Some("0o" | "0O") => Some(8),
        Some("0b" | "0B") => Some(2),
        _ => None,
    };
    if let Some(radix) = radix {
        return u64::from_str_radix(&value[2..], radix)
            .ok()
            .map(|n| n as f64);
    }
    value.parse().ok()
}

pub fn parse_run_timeout(value: Option<&Value>, field: &str) -> Result<Option<f64>, String> {
    let Some(value) = value else {
        return Ok(None);
    };
    let seconds = value
        .as_f64()
        .or_else(|| value.as_str().and_then(string_number));
    match seconds {
        Some(seconds) if seconds.is_finite() && (1.0..=86400.0).contains(&seconds) => {
            Ok(Some(seconds))
        }
        _ => Err(format!("{field} must be between 1 and 86400 seconds.")),
    }
}

pub fn attempt_timeout(
    config: &Value,
    adapter: &str,
    explicit: Option<&Value>,
) -> Result<f64, String> {
    if let Some(seconds) = parse_run_timeout(explicit, "timeoutSec")? {
        return Ok(seconds);
    }
    if let Some(seconds) = parse_run_timeout(
        config["adapters"][adapter].get("timeoutSec"),
        &format!("adapters.{adapter}.timeoutSec"),
    )? {
        return Ok(seconds);
    }
    Ok(
        parse_run_timeout(config["policy"].get("timeoutSec"), "policy.timeoutSec")?
            .unwrap_or(900.0),
    )
}

pub fn validate(raw: &Value) -> Result<(), String> {
    let raw = raw.as_object().ok_or("Expected a JSON object.")?;
    for section in ["policy", "adapters", "probe", "routing", "preferences"] {
        if raw.get(section).is_some_and(|value| !value.is_object()) {
            return Err(format!("{section} must be an object."));
        }
    }
    parse_run_timeout(
        raw.get("policy").and_then(|p| p.get("timeoutSec")),
        "policy.timeoutSec",
    )?;
    if let Some(adapters) = raw.get("adapters").and_then(Value::as_object) {
        for (id, adapter) in adapters {
            if !adapter.is_object() {
                return Err(format!("adapters.{id} must be an object."));
            }
            parse_run_timeout(
                adapter.get("timeoutSec"),
                &format!("adapters.{id}.timeoutSec"),
            )?;
        }
    }
    Ok(())
}

pub(crate) fn migrate(raw: &Value) -> Value {
    let mut raw = raw.clone();
    if raw["version"].as_f64() == Some(2.0) {
        return raw;
    }
    for id in ADAPTER_IDS {
        if let Some(adapter) = raw
            .get_mut("adapters")
            .and_then(|a| a.get_mut(id))
            .and_then(Value::as_object_mut)
        {
            // V1 persisted a per-adapter 900-second default even for settings
            // inheriting the user's policy timeout.
            if adapter.get("timeoutSec").and_then(Value::as_f64) == Some(900.0) {
                adapter.remove("timeoutSec");
            }
        }
    }
    raw["version"] = json!(2);
    raw
}

pub fn agent_ids(config: &Value) -> Vec<String> {
    config["adapters"].as_object().map_or_else(
        || ADAPTER_IDS.iter().map(|id| (*id).to_owned()).collect(),
        |adapters| adapters.keys().cloned().collect(),
    )
}

pub fn normalize_order(input: &Value, config: &Value) -> Vec<String> {
    let valid = agent_ids(config);
    let mut result = Vec::new();
    if let Some(input) = input.as_array() {
        for item in input {
            let Some(id) = item.as_str() else { continue };
            let id = id.to_lowercase();
            if valid.contains(&id) && !result.contains(&id) {
                result.push(id);
            }
        }
    }
    for id in valid {
        if !result.contains(&id) {
            result.push(id);
        }
    }
    result
}

pub fn order(config: &Value, mode: &str) -> Vec<String> {
    order_with_override(config, mode, None)
}

pub fn order_with_override(config: &Value, mode: &str, explicit: Option<&Value>) -> Vec<String> {
    let route = if mode == "read" { "read" } else { "write" };
    let explicit = explicit.filter(|value| value.as_array().is_some_and(|a| !a.is_empty()));
    normalize_order(explicit.unwrap_or(&config["routing"][route]), config)
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64() != Some(0.0),
        Value::String(value) => !value.is_empty(),
        _ => true,
    }
}

/// Merge a host's config with a registry which the caller has already validated.
/// The registry owner supplies the shared path and revision metadata separately.
pub fn effective_config(user: Option<&Value>, registry: Option<&Value>) -> Result<Value, String> {
    let mut config = defaults();
    let empty_registry = json!({"enabled": true, "agents": {}, "controllers": {}});
    let registry = registry.unwrap_or(&empty_registry);
    let agents = registry["agents"]
        .as_object()
        .ok_or("Registry agents must be an object.")?;
    let controllers = registry["controllers"]
        .as_object()
        .ok_or("Registry controllers must be an object.")?;
    let registry_enabled = registry["enabled"] != json!(false);
    if registry_enabled {
        deep_merge(&mut config["adapters"], &registry["agents"]);
    }
    let allowed = agent_ids(&config);
    if let Some(user) = user {
        validate(user)?;
        deep_merge(&mut config, &migrate(user));
    }
    let object = config.as_object_mut().expect("validated config object");
    object.remove("quota");
    config["adapters"]
        .as_object_mut()
        .expect("validated adapters object")
        .retain(|id, _| allowed.contains(id));
    config["registry"] = json!({
        "enabled": registry_enabled,
        "agents": agents.keys().collect::<Vec<_>>(),
        "controllers": controllers.keys().collect::<Vec<_>>()
    });
    config["order"] = json!(normalize_order(&config["order"], &config));
    let mut routing = json!({});
    for mode in ["write", "read"] {
        let value = &config["routing"][mode];
        let value = if truthy(value) {
            value
        } else {
            &config["order"]
        };
        routing[mode] = json!(normalize_order(value, &config));
    }
    config["routing"] = routing;
    Ok(config)
}

pub fn load(home: &Path) -> Result<Value, String> {
    load_inner(home, None)
}

pub fn load_with_registry(home: &Path, registry: &Value) -> Result<Value, String> {
    load_inner(home, Some(registry))
}

fn load_inner(home: &Path, registry: Option<&Value>) -> Result<Value, String> {
    let path = home.join("config.json");
    let invalid = |message: &str| format!("Invalid configuration at {}: {message}", path.display());
    let stored = match fs::read_to_string(&path) {
        Ok(text) => Some(
            serde_json::from_str::<Value>(&text)
                .map_err(|_| invalid("Fix the JSON or move the file aside."))?,
        ),
        Err(error) if error.kind() == ErrorKind::NotFound => None,
        Err(error) => return Err(invalid(&format!("Cannot read the file ({error})."))),
    };
    effective_config(stored.as_ref(), registry).map_err(|error| invalid(&error))
}

/// Resolve an explicit process-supplied home, independently of other hosts.
pub fn bridge_home(
    user_home: &Path,
    codex_home: Option<&Path>,
    configured_home: Option<&Path>,
) -> Result<PathBuf, String> {
    let fallback = codex_home
        .filter(|path| !path.as_os_str().is_empty())
        .map_or_else(|| user_home.join(".codex"), Path::to_path_buf)
        .join("agent-bridge");
    let path = configured_home
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or(&fallback);
    let expanded = expand_home(path, user_home);
    normalized_absolute(&expanded)
}

fn expand_home(path: &Path, user_home: &Path) -> PathBuf {
    if let Some(text) = path.to_str() {
        if text == "~" {
            return user_home.to_path_buf();
        }
        if let Some(rest) = text.strip_prefix("~/").or_else(|| text.strip_prefix("~\\")) {
            return user_home.join(rest);
        }
    }
    path.to_path_buf()
}

fn normalized_absolute(path: &Path) -> Result<PathBuf, String> {
    let absolute = std::path::absolute(path).map_err(|error| error.to_string())?;
    let mut normalized = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    Ok(normalized)
}

/// Resolve host identity once from trusted explicit inputs.
pub fn host_for_home(
    home: &Path,
    user_home: &Path,
    configured_host: Option<&str>,
) -> Option<String> {
    if let Some(host) = configured_host
        .map(str::trim)
        .filter(|host| !host.is_empty())
    {
        return Some(host.to_lowercase());
    }
    let home = normalized_absolute(home).ok()?;
    let opencode_home = normalized_absolute(
        &user_home
            .join(".config")
            .join("opencode")
            .join("agent-bridge")
            .join("state"),
    )
    .ok()?;
    let matches = if cfg!(windows) {
        home.to_string_lossy().to_lowercase() == opencode_home.to_string_lossy().to_lowercase()
    } else {
        home == opencode_home
    };
    matches.then(|| "opencode".to_owned())
}

/// Account-only queries may inspect a disabled or same-host adapter.
pub fn adapter_exclusion(
    config: &Value,
    id: &str,
    host: Option<&str>,
    account_only: bool,
) -> Option<&'static str> {
    if account_only {
        return None;
    }
    let adapter = &config["adapters"][id];
    let adapter_host = adapter["hostId"]
        .as_str()
        .filter(|host| !host.is_empty())
        .unwrap_or(id);
    if host == Some(adapter_host) {
        return Some("agent matches the current host");
    }
    if adapter["enabled"] == json!(false) {
        return Some("disabled in config");
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_preserve_builtin_priority_and_settings() {
        let config = effective_config(None, None).unwrap();
        assert_eq!(order(&config, "write"), ADAPTER_IDS);
        assert_eq!(order(&config, "read"), ADAPTER_IDS);
        assert_eq!(config["version"], 2);
        assert_eq!(config["probe"]["ttlMs"], 300000);
        assert_eq!(config["policy"]["maxOutputBytes"], 8388608);
        assert_eq!(
            config["adapters"]["opencode"]["capabilities"]["read"],
            false
        );
        assert_eq!(config["adapters"]["copilot"]["maxAiCredits"], 30);
        assert_eq!(config["policy"]["autoFallback"], false);
        assert_eq!(config["policy"]["maxAutoFallbacks"], 1);
        assert_eq!(
            config["adapters"]["opencode"]["capabilities"]["readIsolation"],
            "none"
        );
        for id in ["qoder", "codebuddy", "copilot"] {
            assert_eq!(
                config["adapters"][id]["capabilities"]["readIsolation"],
                "prompt"
            );
        }
        assert_eq!(
            config["adapters"]["trae"]["capabilities"]["readIsolation"],
            "sandbox"
        );
    }

    #[test]
    fn merges_host_overrides_and_registered_agents() {
        let registry = json!({
            "enabled": true,
            "agents": {
                "z-custom": {"transport": "cli", "enabled": true, "models": {"write": ["base"]}},
                "a-custom": {"transport": "acp"}
            },
            "controllers": {"editor": {}}
        });
        let raw = json!({
            "adapters": {
                "z-custom": {"enabled": false, "models": {"write": ["中文模型"]}},
                "unknown": {},
                "codebuddy": {"models": {"read": ["one"]}}
            },
            "routing": {"read": ["COPILOT", "copilot", "unknown", "a-custom"]},
            "quota": {"deprecated": true},
            "future": {"field": true}
        });
        let config = effective_config(Some(&raw), Some(&registry)).unwrap();
        assert_eq!(
            config["adapters"]["z-custom"]["models"]["write"],
            json!(["中文模型"])
        );
        assert_eq!(config["adapters"]["z-custom"]["transport"], "cli");
        assert_eq!(config["adapters"]["z-custom"]["enabled"], false);
        assert_eq!(
            config["adapters"]["codebuddy"]["models"]["read"],
            json!(["one"])
        );
        assert_eq!(
            config["adapters"]["codebuddy"]["models"]["write"],
            json!(["glm-5.3-flash", "hy4flash-free"])
        );
        assert!(config["adapters"].get("unknown").is_none());
        assert!(config.get("quota").is_none());
        assert_eq!(config["future"]["field"], true);
        assert_eq!(
            order(&config, "write"),
            [
                "opencode",
                "qoder",
                "codebuddy",
                "copilot",
                "trae",
                "z-custom",
                "a-custom"
            ]
        );
        assert_eq!(
            order(&config, "read"),
            [
                "copilot",
                "a-custom",
                "opencode",
                "qoder",
                "codebuddy",
                "trae",
                "z-custom"
            ]
        );
        assert_eq!(
            order_with_override(&config, "write", Some(&json!(["trae"])))[0],
            "trae"
        );
        let mut disabled = registry;
        disabled["enabled"] = json!(false);
        let config = effective_config(Some(&raw), Some(&disabled)).unwrap();
        assert_eq!(order(&config, "write"), ADAPTER_IDS);
        assert_eq!(
            config["registry"]["agents"],
            json!(["z-custom", "a-custom"])
        );
        assert!(config["adapters"].get("z-custom").is_none());
    }

    #[test]
    fn migrates_legacy_timeout_and_preserves_v2_override() {
        let mut raw = json!({
            "version": 1,
            "policy": {"timeoutSec": "5"},
            "adapters": {"qoder": {"timeoutSec": 900}, "trae": {"timeoutSec": 7}}
        });
        let config = effective_config(Some(&raw), None).unwrap();
        assert_eq!(attempt_timeout(&config, "qoder", None).unwrap(), 5.0);
        assert_eq!(attempt_timeout(&config, "trae", None).unwrap(), 7.0);
        assert_eq!(
            attempt_timeout(&config, "trae", Some(&json!(1.5))).unwrap(),
            1.5
        );
        assert!(config["adapters"]["qoder"].get("timeoutSec").is_none());
        raw["version"] = json!(2);
        let config = effective_config(Some(&raw), None).unwrap();
        assert_eq!(attempt_timeout(&config, "qoder", None).unwrap(), 900.0);
        for invalid in [
            json!(0),
            json!(86401),
            json!(null),
            json!(true),
            json!(""),
            json!("NaN"),
        ] {
            assert!(parse_run_timeout(Some(&invalid), "timeoutSec").is_err());
        }
        assert_eq!(
            parse_run_timeout(Some(&json!("0x10")), "timeoutSec").unwrap(),
            Some(16.0)
        );
        assert!(validate(&json!({"probe": []})).is_err());
        assert!(validate(&json!({"adapters": {"qoder": null}})).is_err());
        assert!(validate(&json!({"policy": {"timeoutSec": null}})).is_err());
    }

    #[test]
    fn isolates_explicit_hosts_and_accounts() {
        let user = std::env::temp_dir().join("aqr-test-user");
        let codex = bridge_home(&user, None, None).unwrap();
        assert_eq!(codex, user.join(".codex").join("agent-bridge"));
        let opencode = bridge_home(
            &user,
            None,
            Some(Path::new("~/.config/opencode/agent-bridge/state")),
        )
        .unwrap();
        assert_eq!(host_for_home(&codex, &user, None), None);
        assert_eq!(
            host_for_home(&opencode, &user, None).as_deref(),
            Some("opencode")
        );
        assert_eq!(
            host_for_home(&opencode, &user, Some(" Codex ")).as_deref(),
            Some("codex")
        );
        let config = effective_config(
            Some(&json!({"adapters": {"qoder": {"enabled": false}}})),
            None,
        )
        .unwrap();
        assert_eq!(
            adapter_exclusion(&config, "opencode", Some("opencode"), false),
            Some("agent matches the current host")
        );
        assert_eq!(
            adapter_exclusion(&config, "qoder", Some("codex"), false),
            Some("disabled in config")
        );
        assert_eq!(
            adapter_exclusion(&config, "qoder", Some("codex"), true),
            None
        );
        assert_eq!(
            adapter_exclusion(&config, "opencode", Some("opencode"), true),
            None
        );
    }

    #[test]
    fn reads_without_creating_and_fails_on_corrupt_config() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let home = std::env::temp_dir().join(format!("aqr-config-{}-{unique}", std::process::id()));
        assert!(!home.exists());
        let config = load(&home).unwrap();
        assert_eq!(config["policy"]["timeoutSec"], 900);
        assert!(!home.exists());
        fs::create_dir(&home).unwrap();
        let path = home.join("config.json");
        fs::write(&path, "{ malformed").unwrap();
        let error = load(&home).unwrap_err();
        assert!(error.contains("Invalid configuration"));
        assert!(error.contains("Fix the JSON"));
        assert_eq!(fs::read_to_string(&path).unwrap(), "{ malformed");
        fs::write(&path, r#"{"preferences":[]}"#).unwrap();
        assert!(load(&home)
            .unwrap_err()
            .contains("preferences must be an object"));
        fs::write(&path, r#"{"routing":{"read":["trae"]}}"#).unwrap();
        assert_eq!(order(&load(&home).unwrap(), "read")[0], "trae");
        fs::remove_file(path).unwrap();
        fs::remove_dir(home).unwrap();
    }
}
