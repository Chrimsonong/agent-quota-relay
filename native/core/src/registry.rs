use crate::{config, storage};
use regex::Regex;
use serde_json::{json, Value};
use std::{
    env,
    path::{Component, Path, PathBuf},
    sync::OnceLock,
};

fn user_home() -> PathBuf {
    env::var_os("USERPROFILE")
        .filter(|value| !value.is_empty())
        .or_else(|| env::var_os("HOME").filter(|value| !value.is_empty()))
        .map(PathBuf::from)
        .or_else(env::home_dir)
        .expect("User directory")
}

fn expand_home(path: &Path) -> PathBuf {
    if let Some(text) = path.to_str() {
        if text == "~" {
            return user_home();
        }
        if let Some(rest) = text.strip_prefix("~/").or_else(|| text.strip_prefix("~\\")) {
            return user_home().join(rest);
        }
    }
    path.to_owned()
}

fn absolute_path(path: &Path) -> Result<PathBuf, String> {
    let absolute = std::path::absolute(expand_home(path)).map_err(|error| error.to_string())?;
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

/// Only process configuration may set the shared registry path.
pub fn path() -> PathBuf {
    let configured = env::var_os("AGENT_BRIDGE_REGISTRY")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| user_home().join(".agent-bridge").join("registry.json"));
    absolute_path(&configured).expect("Registry path")
}

fn empty_registry() -> Value {
    json!({"version": 1, "enabled": true, "agents": {}, "controllers": {}})
}

fn trim(value: &str) -> &str {
    value.trim_matches(|ch: char| ch.is_whitespace() || ch == '\u{feff}')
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

fn clean_string(value: &Value, field: &str, max: usize) -> Result<String, String> {
    value
        .as_str()
        .filter(|value| {
            value.encode_utf16().count() <= max
                && !value.chars().any(|ch| ch.is_ascii_control())
                && !trim(value).is_empty()
        })
        .map(|value| trim(value).to_owned())
        .ok_or_else(|| format!("{field} must be a valid string."))
}

fn clean_id(value: &Value, field: &str) -> Result<String, String> {
    let id = clean_string(value, field, 64)?.to_lowercase();
    if !id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        || !id.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'.' | b'_' | b'-')
        })
    {
        return Err(format!(
            "{field} must contain only lowercase letters, digits, dots, underscores or dashes."
        ));
    }
    Ok(id)
}

fn reserved(id: &str) -> bool {
    matches!(
        id,
        "codex"
            | "claude"
            | "opencode"
            | "qoder"
            | "codebuddy"
            | "copilot"
            | "trae"
            | "constructor"
            | "__defineGetter__"
            | "__defineSetter__"
            | "hasOwnProperty"
            | "__lookupGetter__"
            | "__lookupSetter__"
            | "isPrototypeOf"
            | "propertyIsEnumerable"
            | "toString"
            | "valueOf"
            | "__proto__"
            | "toLocaleString"
    )
}

fn string_array(
    value: &Value,
    field: &str,
    max: usize,
    max_item: usize,
    required: bool,
) -> Result<Value, String> {
    let values = value
        .as_array()
        .filter(|values| values.len() <= max && (!required || !values.is_empty()))
        .ok_or_else(|| {
            format!(
                "{field} must be an array with {} {max} item(s).",
                if required {
                    "at least one and at most"
                } else {
                    "up to"
                }
            )
        })?;
    let strings = values
        .iter()
        .map(|value| clean_string(value, field, max_item))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(json!(strings))
}

fn clean_models(value: &Value) -> Result<Value, String> {
    if !value.is_object() {
        return Err("models must be an object.".into());
    }
    let mut out = json!({});
    for mode in ["write", "read", "smoke"] {
        if let Some(models) = value.get(mode) {
            out[mode] = string_array(models, &format!("models.{mode}"), 20, 256, true)?;
        }
    }
    if out.get("smoke").is_none() {
        return Err("models.smoke must contain at least one model.".into());
    }
    Ok(out)
}

fn clean_acp(value: Option<&Value>) -> Result<Value, String> {
    let mut out = json!({});
    if let Some(value) = value {
        if !value.is_object() {
            return Err("acp must be an object.".into());
        }
        if value
            .get("protocolVersion")
            .is_some_and(|version| version.as_f64() != Some(1.0))
        {
            return Err("Only ACP protocolVersion 1 is supported.".into());
        }
        out["protocolVersion"] = json!(1);
        for name in ["modelOptionId", "effortOptionId"] {
            if let Some(option) = value.get(name) {
                out[name] = json!(clean_string(option, &format!("acp.{name}"), 80)?);
            }
        }
        if value.get("modeOptionId").is_some() || value.get("modeValue").is_some() {
            if !truthy(&value["modeOptionId"]) || !truthy(&value["modeValue"]) {
                return Err("acp.modeOptionId and acp.modeValue must be provided together.".into());
            }
            for name in ["modeOptionId", "modeValue"] {
                out[name] = json!(clean_string(&value[name], &format!("acp.{name}"), 80)?);
            }
        }
    }
    if out.get("modelOptionId").is_none() {
        out["modelOptionId"] = json!("model");
    }
    Ok(out)
}

fn includes_token(args: &Value, token: &str) -> bool {
    args.as_array().is_some_and(|args| {
        args.iter().any(|arg| {
            arg.as_str()
                .is_some_and(|argument| argument.contains(token))
        })
    })
}

fn clean_cli(value: Option<&Value>, stdin: &Value) -> Result<Value, String> {
    let empty = json!({});
    let value = value.unwrap_or(&empty);
    if !value.is_object() {
        return Err("cli must be an object.".into());
    }
    let mut out = json!({});
    if let Some(args) = value.get("args") {
        out["args"] = string_array(args, "cli.args", 64, 4096, false)?;
    }
    if let Some(output) = value.get("output") {
        if !output.is_object() || output["profile"] != "bridge-result-v1" {
            return Err("cli.output.profile must be bridge-result-v1.".into());
        }
    }
    let contains_prompt = includes_token(&out["args"], "{{prompt}}");
    if stdin == "prompt" && contains_prompt {
        return Err("cli.args cannot contain {{prompt}} when stdin is prompt.".into());
    }
    if stdin.is_null() && !contains_prompt {
        return Err("cli.args must contain {{prompt}} when stdin is null.".into());
    }
    out["output"] = json!({"profile": "bridge-result-v1"});
    if let Some(args) = value.get("addDirArgs") {
        let args = string_array(args, "cli.addDirArgs", 16, 4096, true)?;
        if !includes_token(&args, "{{dir}}") {
            return Err("cli.addDirArgs must include a {{dir}} token.".into());
        }
        out["addDirArgs"] = args;
    }
    Ok(out)
}

fn credential_key() -> &'static Regex {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    PATTERN.get_or_init(|| Regex::new(
        r"(?i)API[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|AUTH[_-]?TOKEN|SESSION[_-]?TOKEN|PRIVATE[_-]?KEY|CLIENT[_-]?SECRET|SECRET|PASSWORD|PASSWD|CREDENTIAL|BEARER"
    ).expect("credential key pattern"))
}

fn credential_value() -> &'static Regex {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    PATTERN.get_or_init(|| Regex::new(
        r"(?i)(?:--)?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|password|passwd|secret)\s*[=:]\s*\S+|(?:bearer\s+|github_pat_|oc_sk_|sk-)[A-Za-z0-9._-]{8,}"
    ).expect("credential value pattern"))
}

pub fn assert_no_credentials(value: &Value) -> Result<(), String> {
    match value {
        Value::Object(fields) => {
            for (key, value) in fields {
                if credential_key().is_match(key) {
                    return Err("Registry fields cannot contain credentials.".into());
                }
                assert_no_credentials(value)?;
            }
        }
        Value::Array(values) => {
            for value in values {
                assert_no_credentials(value)?;
            }
        }
        Value::String(value) if credential_value().is_match(value) => {
            return Err("Registry values cannot contain credentials.".into());
        }
        _ => {}
    }
    Ok(())
}

fn timeout(value: &Value) -> Result<u64, String> {
    // Registry definitions used JavaScript Number conversion before enforcing
    // the integer range. Typical persisted values are JSON numbers or strings.
    let value = if value == true {
        json!(1)
    } else {
        value.clone()
    };
    let seconds = config::parse_run_timeout(Some(&value), "timeoutSec")?
        .ok_or("timeoutSec must be between 1 and 86400.")?;
    if seconds.fract() != 0.0 {
        return Err("timeoutSec must be between 1 and 86400.".into());
    }
    Ok(seconds as u64)
}

fn preserve_existing_read_isolation(existing: Option<&Value>, mut input: Value) -> Value {
    if input["capabilities"].is_object() && input["capabilities"].get("readIsolation").is_none() {
        if let Some(level) = existing.and_then(|value| value["capabilities"].get("readIsolation")) {
            input["capabilities"]["readIsolation"] = level.clone();
        }
    }
    input
}

pub fn validate_agent(input: &Value) -> Result<Value, String> {
    if !input.is_object() {
        return Err("Agent definition must be an object.".into());
    }
    assert_no_credentials(input)?;
    let id = clean_id(&input["id"], "id")?;
    if reserved(&id) {
        return Err(format!("Agent id is reserved: {id}"));
    }
    let transport = input["transport"]
        .as_str()
        .filter(|value| matches!(*value, "acp" | "cli"))
        .ok_or("transport must be acp or cli.")?;
    let stdin = &input["stdin"];
    if !stdin.is_null() && stdin != "prompt" {
        return Err("stdin must be prompt or null.".into());
    }
    if transport == "acp" && !stdin.is_null() {
        return Err("ACP agents send prompts through session/prompt, not stdin.".into());
    }
    let required_permissions = if transport == "acp" {
        "workspace-v1"
    } else {
        "agent-managed"
    };
    if truthy(&input["permissions"]) && input["permissions"] != required_permissions {
        return Err(format!(
            "{} agents {} permissions {required_permissions}.",
            transport.to_uppercase(),
            if transport == "acp" {
                "support"
            } else {
                "must use"
            }
        ));
    }
    let default_capabilities = json!({"read": true, "write": true});
    let capabilities = if truthy(&input["capabilities"]) {
        &input["capabilities"]
    } else {
        &default_capabilities
    };
    if !capabilities.is_object()
        || !capabilities["read"].is_boolean()
        || !capabilities["write"].is_boolean()
    {
        return Err("capabilities.read and capabilities.write must be booleans.".into());
    }
    let read_isolation = match capabilities.get("readIsolation") {
        Some(value) => value
            .as_str()
            .filter(|value| crate::auto_fallback::READ_ISOLATION_LEVELS.contains(value))
            .ok_or(
                "capabilities.read/write must be booleans and readIsolation must be none, prompt, permission or sandbox.",
            )?
            .to_owned(),
        None if transport == "acp" && required_permissions == "workspace-v1" => {
            "permission".to_owned()
        }
        None => "none".to_owned(),
    };
    let default_label = json!(id);
    let label = if truthy(&input["label"]) {
        &input["label"]
    } else {
        &default_label
    };
    let mut definition = json!({
        "id": id,
        "label": clean_string(label, "label", 120)?,
        "transport": transport,
        "command": string_array(&input["command"], "command", 24, 1024, true)?,
        "enabled": input["enabled"] != false,
        "models": clean_models(&input["models"])?,
        "capabilities": {"read": capabilities["read"], "write": capabilities["write"], "readIsolation": read_isolation},
        "permissions": required_permissions,
        "source": "registry"
    });
    if let Some(host) = input.get("hostId") {
        definition["hostId"] = json!(clean_id(host, "hostId")?);
    }
    if let Some(value) = input.get("timeoutSec") {
        definition["timeoutSec"] = json!(timeout(value)?);
    }
    if !stdin.is_null() {
        definition["stdin"] = stdin.clone();
    }
    if transport == "acp" {
        definition["acp"] = clean_acp(input.get("acp"))?;
    } else {
        definition["cli"] = clean_cli(input.get("cli"), stdin)?;
    }
    Ok(definition)
}

pub fn validate_controller(input: &Value) -> Result<Value, String> {
    if !input.is_object() {
        return Err("Controller definition must be an object.".into());
    }
    assert_no_credentials(input)?;
    let id = clean_id(&input["id"], "id")?;
    if reserved(&id) {
        return Err(format!("Controller id is reserved: {id}"));
    }
    let raw_home = clean_string(&input["bridgeHome"], "bridgeHome", 1024)?;
    let expanded = expand_home(Path::new(&raw_home));
    if !expanded.is_absolute() {
        return Err("bridgeHome must be an absolute path.".into());
    }
    let home = absolute_path(&expanded)?;
    let default_label = json!(id);
    let label = if truthy(&input["label"]) {
        &input["label"]
    } else {
        &default_label
    };
    Ok(json!({
        "id": id,
        "label": clean_string(label, "label", 120)?,
        "bridgeHome": home,
        "kind": "custom"
    }))
}

fn registry_entries(value: &Value) -> Vec<(&String, &Value)> {
    let mut entries: Vec<_> = value
        .as_object()
        .expect("validated registry section")
        .iter()
        .collect();
    // Object.entries uses numeric array-index keys first, followed by the
    // remaining keys in insertion order.
    entries.sort_by_key(|(key, _)| {
        let index = key
            .parse::<u32>()
            .ok()
            .filter(|index| *index != u32::MAX && index.to_string() == **key);
        (index.is_none(), index.unwrap_or(0))
    });
    entries
}

pub fn validate(raw: &Value) -> Result<Value, String> {
    if !raw.is_object() {
        return Err("Registry must be an object.".into());
    }
    if raw
        .get("version")
        .is_some_and(|version| version.as_f64() != Some(1.0))
    {
        return Err("Unsupported registry version.".into());
    }
    if raw.get("enabled").is_some_and(|value| !value.is_boolean()) {
        return Err("registry.enabled must be boolean.".into());
    }
    let mut out = empty_registry();
    out["enabled"] = json!(raw["enabled"] != false);
    for (section, validate_definition, kind) in [
        (
            "agents",
            validate_agent as fn(&Value) -> Result<Value, String>,
            "Agent",
        ),
        (
            "controllers",
            validate_controller as fn(&Value) -> Result<Value, String>,
            "Controller",
        ),
    ] {
        let Some(value) = raw.get(section) else {
            continue;
        };
        if !value.is_object() {
            return Err(format!("registry.{section} must be an object."));
        }
        for (key, value) in registry_entries(value) {
            if !value.is_object() {
                return Err(format!("{kind} definition must be an object."));
            }
            let mut candidate = value.clone();
            if !truthy(&candidate["id"]) {
                candidate["id"] = json!(key);
            }
            let definition = validate_definition(&candidate)?;
            let id = definition["id"].as_str().expect("validated id");
            if id != key.to_lowercase() {
                return Err(format!("{kind} key does not match id: {key}"));
            }
            out[section][id] = definition.clone();
        }
    }
    Ok(out)
}

pub fn load(path: &Path) -> Result<Value, String> {
    match storage::read(path)
        .map_err(|error| format!("Cannot read Agent Bridge registry: {error}"))?
    {
        Some(raw) => validate(&raw),
        None => Ok(empty_registry()),
    }
}

/// Hash the validated and cleaned registry, as returned by load or validate.
pub fn revision(registry: &Value) -> String {
    storage::revision(registry)
}

pub fn request(p: &Value) -> Result<Value, String> {
    let path = path();
    if p["method"] == "GET" {
        let mut value = load(&path)?;
        value["revision"] = json!(revision(&value));
        value["path"] = json!(path);
        return Ok(value);
    }
    storage::update_file(&path, &path.with_added_extension("lock"), |raw| {
        if raw.is_null() {
            *raw = json!({})
        }
        let mut next = validate(raw)?;
        match (p["method"].as_str(), p["kind"].as_str()) {
            (Some("POST"), Some("enabled")) if p["enabled"].is_boolean() => {
                next["enabled"] = p["enabled"].clone()
            }
            (Some("POST"), Some(kind @ ("agents" | "controllers"))) => {
                let def = if kind == "agents" {
                    let input = p["definition"].clone();
                    let existing = input["id"]
                        .as_str()
                        .and_then(|id| next["agents"].get(id.trim().to_lowercase().as_str()));
                    validate_agent(&preserve_existing_read_isolation(existing, input))?
                } else {
                    validate_controller(&p["definition"])?
                };
                let id = def["id"].as_str().ok_or("Invalid id")?.to_owned();
                next[kind][&id] = def;
            }
            (Some("DELETE"), Some(kind @ ("agents" | "controllers"))) => {
                let id = p["id"].as_str().ok_or("Missing id")?.trim().to_lowercase();
                next[kind].as_object_mut().unwrap().remove(&id);
            }
            _ => return Err("Invalid registration request".into()),
        }
        *raw = validate(&next)?;
        Ok(raw.clone())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn agent() -> Value {
        json!({
            "id": "my-acp", "label": "自定义代理", "transport": "acp",
            "command": [" node ", "agent.mjs", "acp"],
            "models": {"write": ["provider/model"], "read": ["provider/model"], "smoke": ["provider/model"]},
            "capabilities": {"read": true, "write": true},
            "acp": {"modelOptionId": "model"}
        })
    }

    fn cli_agent() -> Value {
        json!({
            "id": "my-cli", "transport": "cli", "command": ["node", "cli.mjs"],
            "stdin": "prompt", "models": {"write": ["model-a"], "smoke": ["model-a"]},
            "capabilities": {"read": false, "write": true},
            "cli": {"args": ["--model", "{{model}}"], "addDirArgs": ["--add-dir", "{{dir}}"]}
        })
    }

    #[test]
    fn cleans_registry_definitions_in_order() {
        let root = env::temp_dir();
        let raw = json!({
            "agents": {"my-acp": agent(), "my-cli": cli_agent()},
            "controllers": {"my-editor": {"label": " Editor ", "bridgeHome": root.join("editor-state")}}
        });
        let registry = validate(&raw).unwrap();
        assert_eq!(registry["version"], 1);
        assert_eq!(registry["enabled"], true);
        assert_eq!(
            registry["agents"]["my-acp"]["command"],
            json!(["node", "agent.mjs", "acp"])
        );
        assert_eq!(registry["agents"]["my-acp"]["permissions"], "workspace-v1");
        assert_eq!(
            registry["agents"]["my-acp"]["acp"],
            json!({"protocolVersion": 1, "modelOptionId": "model"})
        );
        assert_eq!(registry["agents"]["my-cli"]["stdin"], "prompt");
        assert_eq!(registry["agents"]["my-cli"]["permissions"], "agent-managed");
        assert_eq!(
            registry["agents"]["my-acp"]["capabilities"]["readIsolation"],
            "permission"
        );
        assert_eq!(
            registry["agents"]["my-cli"]["capabilities"]["readIsolation"],
            "none"
        );
        assert_eq!(
            registry["agents"]["my-cli"]["cli"]["output"]["profile"],
            "bridge-result-v1"
        );
        assert_eq!(registry["controllers"]["my-editor"]["kind"], "custom");
        assert_eq!(registry["controllers"]["my-editor"]["label"], "Editor");
        assert_eq!(
            registry["agents"]
                .as_object()
                .unwrap()
                .keys()
                .collect::<Vec<_>>(),
            ["my-acp", "my-cli"]
        );
        assert_eq!(registry, validate(&registry).unwrap());
        assert_eq!(revision(&registry), revision(&validate(&registry).unwrap()));
        assert_eq!(revision(&registry).len(), 64);
    }

    #[test]
    fn rejects_invalid_definitions_and_credentials() {
        for (field, value, error) in [
            ("id", json!("Bad ID"), "lowercase letters"),
            ("id", json!("constructor"), "reserved"),
            ("transport", json!("http"), "transport"),
            ("command", json!([]), "command"),
            ("apiKey", json!("synthetic-value"), "credentials"),
            (
                "command",
                json!(["node", "--api-key=fake-test-value"]),
                "credentials",
            ),
            ("capabilities", json!({"read": true}), "capabilities"),
            (
                "capabilities",
                json!({"read": true, "write": true, "readIsolation": "trust-me"}),
                "readIsolation",
            ),
            ("models", json!({"smoke": []}), "models.smoke"),
            ("acp", json!({"protocolVersion": 2}), "protocolVersion"),
            ("acp", json!({"modeOptionId": "mode"}), "provided together"),
            ("stdin", json!("prompt"), "ACP"),
            ("timeoutSec", json!(1.25), "timeoutSec"),
        ] {
            let mut invalid = agent();
            invalid[field] = value;
            assert!(
                validate_agent(&invalid).unwrap_err().contains(error),
                "{field}: {error}"
            );
        }
        let mut invalid = cli_agent();
        invalid["cli"]["args"] = json!(["{{prompt}}"]);
        assert!(validate_agent(&invalid)
            .unwrap_err()
            .contains("cannot contain"));
        invalid["cli"]["args"] = json!(["--flag"]);
        invalid["stdin"] = Value::Null;
        assert!(validate_agent(&invalid)
            .unwrap_err()
            .contains("must contain"));
        invalid["stdin"] = json!("prompt");
        invalid["cli"]["addDirArgs"] = json!(["--add-dir"]);
        assert!(validate_agent(&invalid).unwrap_err().contains("{{dir}}"));
        assert!(
            validate_controller(&json!({"id": "editor", "bridgeHome": "relative/path"}))
                .unwrap_err()
                .contains("absolute path")
        );
        assert!(validate(&json!({"agents": {"wrong-key": agent()}}))
            .unwrap_err()
            .contains("does not match"));
        assert!(validate(&json!({"enabled": "true"})).is_err());
        assert!(validate(&json!({"version": 2})).is_err());
        assert!(validate(&json!({"controllers": []})).is_err());
    }

    #[test]
    fn preserves_explicit_read_isolation_when_updating_agent() {
        let mut existing = cli_agent();
        existing["capabilities"]["readIsolation"] = json!("sandbox");
        let existing = validate_agent(&existing).unwrap();
        assert_eq!(existing["capabilities"]["readIsolation"], "sandbox");
        let merged = preserve_existing_read_isolation(Some(&existing), cli_agent());
        assert_eq!(merged["capabilities"]["readIsolation"], "sandbox");
        let mut explicit = cli_agent();
        explicit["capabilities"]["readIsolation"] = json!("none");
        let updated = preserve_existing_read_isolation(Some(&existing), explicit);
        assert_eq!(updated["capabilities"]["readIsolation"], "none");
        let fresh = preserve_existing_read_isolation(None, cli_agent());
        assert!(fresh["capabilities"].get("readIsolation").is_none());
    }

    #[test]
    fn handles_defaults_and_normalized_ids() {
        let mut input = agent();
        input["id"] = json!(" Spaced-ID ");
        input["hostId"] = json!(" Editor-Host ");
        input["timeoutSec"] = json!("25");
        input.as_object_mut().unwrap().remove("acp");
        let cleaned = validate_agent(&input).unwrap();
        assert_eq!(cleaned["id"], "spaced-id");
        assert_eq!(cleaned["hostId"], "editor-host");
        assert_eq!(cleaned["timeoutSec"], 25);
        assert_eq!(cleaned["acp"], json!({"modelOptionId": "model"}));
        assert_eq!(validate(&json!({})).unwrap(), empty_registry());
        let disabled = validate(&json!({"enabled": false, "agents": {"my-acp": agent()}})).unwrap();
        assert_eq!(disabled["enabled"], false);
        assert!(disabled["agents"].get("my-acp").is_some());
    }

    #[test]
    fn reads_registry_without_creating_and_rejects_corruption() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let directory =
            env::temp_dir().join(format!("aqr-registry-{}-{unique}", std::process::id()));
        let path = directory.join("registry.json");
        assert_eq!(load(&path).unwrap(), empty_registry());
        assert!(!directory.exists());
        std::fs::create_dir(&directory).unwrap();
        std::fs::write(&path, "{ corrupt").unwrap();
        assert!(load(&path)
            .unwrap_err()
            .contains("Cannot read Agent Bridge registry"));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{ corrupt");
        std::fs::write(&path, r#"{"version": 2}"#).unwrap();
        assert!(load(&path)
            .unwrap_err()
            .contains("Unsupported registry version"));
        std::fs::write(&path, r#"{"enabled": false}"#).unwrap();
        assert_eq!(load(&path).unwrap()["enabled"], false);
        std::fs::remove_file(path).unwrap();
        std::fs::remove_dir(directory).unwrap();
    }
}
