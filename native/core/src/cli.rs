use relay_core::{control, http_console, registry, rewards, Relay};
use serde_json::{json, Value};
use std::{env, fs, path::PathBuf};

struct Arguments {
    params: Value,
    positional: Vec<String>,
}

fn parse(args: impl Iterator<Item = String>) -> Result<Arguments, String> {
    let mut result = Arguments {
        params: json!({}),
        positional: Vec::new(),
    };
    let mut args = args.peekable();
    while let Some(arg) = args.next() {
        if arg == "--" {
            result.positional.extend(args);
            break;
        }
        if !arg.starts_with("--") {
            result.positional.push(arg);
            continue;
        }
        let (key, inline) = arg[2..]
            .split_once('=')
            .map_or((&arg[2..], None), |(key, v)| (key, Some(v)));
        let p = &mut result.params;
        match key {
            "json" | "live" | "refresh" | "force" | "no-open" | "help" | "auto-fallback"
            | "no-auto-fallback" => {
                if inline.is_some() {
                    return Err(format!("Unexpected value: {key}"));
                }
                p[key] = true.into();
            }
            "task" | "task-file" | "request-file" | "mode" | "cwd" | "adapter" | "model" | "id"
            | "file" | "label" | "bridge-home" | "time" | "port" | "platforms" => {
                p[key] = inline
                    .map(str::to_owned)
                    .or_else(|| args.next())
                    .ok_or_else(|| format!("Missing --{key} value"))?
                    .into();
            }
            "timeout" | "wait" | "max-attempts" | "max-auto-fallbacks" => {
                let number = inline
                    .map(str::to_owned)
                    .or_else(|| args.next())
                    .ok_or_else(|| format!("Missing --{key} value"))?
                    .parse::<u64>()
                    .map_err(|_| format!("Invalid --{key} value"))?;
                p[match key {
                    "timeout" => "timeout_sec",
                    "wait" => "wait_seconds",
                    "max-auto-fallbacks" => "max_auto_fallbacks",
                    _ => "max_attempts",
                }] = number.into();
            }
            "verify" | "read-root" | "order" => {
                let value = inline
                    .map(str::to_owned)
                    .or_else(|| args.next())
                    .ok_or_else(|| format!("Missing --{key} value"))?;
                let target = if key == "read-root" {
                    "read_roots"
                } else {
                    key
                };
                if p[target].is_null() {
                    p[target] = json!([])
                }
                let list = p[target].as_array_mut().unwrap();
                if key == "order" {
                    list.extend(
                        value
                            .split(|c: char| c == ',' || c.is_whitespace())
                            .filter(|s| !s.is_empty())
                            .map(|s| json!(s)),
                    )
                } else {
                    list.push(value.into())
                }
            }
            _ => return Err(format!("Unknown argument: --{key}")),
        }
    }
    Ok(result)
}

fn run_args(mut args: Arguments) -> Result<Value, String> {
    let mut request = if let Some(file) = args.params["request-file"].as_str() {
        serde_json::from_slice::<Value>(&fs::read(file).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?
    } else {
        json!({})
    };
    let object = request.as_object_mut().ok_or("Expected a JSON object")?;
    for (old, new) in [
        ("timeoutSec", "timeout_sec"),
        ("maxAttempts", "max_attempts"),
        ("readRoots", "read_roots"),
        ("autoFallback", "auto_fallback"),
        ("maxAutoFallbacks", "max_auto_fallbacks"),
    ] {
        if let Some(value) = object.remove(old) {
            object.entry(new).or_insert(value);
        }
    }
    if args.params["no-auto-fallback"] == true {
        object.insert("auto_fallback".into(), json!(false));
    } else if args.params["auto-fallback"] == true {
        object.insert("auto_fallback".into(), json!(true));
    }
    if args.params["task"].is_null() {
        if let Some(file) = args.params["task-file"].as_str() {
            args.params["task"] = fs::read_to_string(file).map_err(|e| e.to_string())?.into();
        }
    }
    for key in [
        "task",
        "mode",
        "cwd",
        "adapter",
        "model",
        "verify",
        "read_roots",
        "order",
        "timeout_sec",
        "max_attempts",
        "auto_fallback",
        "max_auto_fallbacks",
        "force",
        "wait_seconds",
        "id",
    ] {
        if let Some(value) = args.params.get(key) {
            object.insert(key.into(), value.clone());
        }
    }
    if !object.contains_key("cwd") {
        object.insert(
            "cwd".into(),
            json!(args
                .positional
                .first()
                .map(PathBuf::from)
                .unwrap_or(env::current_dir().map_err(|e| e.to_string())?)),
        );
    }
    let path = PathBuf::from(object["cwd"].as_str().ok_or("Invalid cwd")?);
    object.insert(
        "cwd".into(),
        json!(path.canonicalize().map_err(|e| e.to_string())?),
    );
    Ok(request)
}

fn register(args: &Arguments, kind: &str) -> Result<Value, String> {
    let action = args
        .positional
        .first()
        .map(String::as_str)
        .unwrap_or("list");
    let id = args.params["id"]
        .as_str()
        .or_else(|| args.positional.get(1).map(String::as_str));
    match action {
        "list" => registry::request(&json!({"method":"GET"})),
        "add" => {
            let definition = if kind == "agents" {
                serde_json::from_slice(
                    &fs::read(args.params["file"].as_str().ok_or("Expected --file")?)
                        .map_err(|e| e.to_string())?,
                )
                .map_err(|e| e.to_string())?
            } else {
                let id = id.ok_or("Missing controller id")?;
                json!({"id":id,"label":args.params["label"].as_str().unwrap_or(id),"bridgeHome":args.params["bridge-home"].as_str().ok_or("Expected --bridge-home")?})
            };
            registry::request(&json!({"method":"POST","kind":kind,"definition":definition}))
        }
        "remove" => {
            registry::request(&json!({"method":"DELETE","kind":kind,"id":id.ok_or("Missing id")?}))
        }
        _ => Err("Unknown registry action".into()),
    }
}

pub fn execute(
    relay: &Relay,
    command: &str,
    args: impl Iterator<Item = String>,
) -> Result<(Value, bool), String> {
    let mut args = parse(args)?;
    let action = args.positional.first().map(String::as_str).unwrap_or("");
    let mut ok = true;
    let value = match command {
        "run" => {
            let request = run_args(args)?;
            let explicit_wait = request.get("wait_seconds").is_some();
            let start = relay.start(&request)?;
            let id = start["run_id"].as_str().ok_or("Missing run id")?;
            let mut run = start["full"].clone();
            while !explicit_wait && !control::terminal(&run) {
                run = relay.wait(id, 90.)?
            }
            ok = run["status"] == "succeeded" || explicit_wait && !control::terminal(&run);
            run
        }
        "status" => relay.call("bridge_status", &args.params)?,
        "doctor" => {
            let status = relay.call("bridge_status", &args.params)?;
            let mut checks = vec![
                json!({"name":"native-runtime","ok":true,"detail":env!("CARGO_PKG_VERSION")}),
                json!({"name":"bridge-home","ok":relay.home.is_dir(),"detail":relay.home}),
            ];
            for a in status["adapters"].as_array().into_iter().flatten() {
                checks.push(json!({"name":format!("adapter:{}",a["id"].as_str().unwrap_or("")),"ok":a["installed"]==true&&a["auth"]!="missing","detail":a["auth"]}));
            }
            ok = checks.iter().all(|c| c["ok"] == true);
            json!({"ok":ok,"checks":checks,"status":status})
        }
        "smoke" => {
            let result = relay.probe(
                args.params["adapter"]
                    .as_str()
                    .ok_or("Expected --adapter")?,
            )?;
            ok = result["ok"] == true;
            result
        }
        "report" | "run-status" | "wait" | "cancel" => {
            if let Some(id) = args.positional.first() {
                args.params["run_id"] = id.clone().into();
            } else if let Some(id) = args.params.get("id").cloned() {
                args.params["run_id"] = id
            }
            let name = match command {
                "run-status" | "report" => "bridge_report",
                "cancel" => "bridge_cancel",
                _ => "bridge_wait",
            };
            let result = relay.call(name, &args.params)?;
            if command == "run-status" || command == "report" {
                result["full"].clone()
            } else {
                result
            }
        }
        "agents" if action == "" || action == "list" => {
            relay.call("bridge_agents", &args.params)?
        }
        "agents" if action == "test" => {
            let id = args.positional.get(1).ok_or("Missing agent id")?;
            let status = relay.call("bridge_status", &json!({"refresh":true,"adapter":id}))?;
            let item = status["adapters"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|a| a["id"].as_str() == Some(id.as_str()))
                .ok_or("Unknown agent")?
                .clone();
            ok = item["ready"] == true;
            item
        }
        "agents" | "controllers" => register(&args, command)?,
        "registry" => match action {
            "" | "status" => registry::request(&json!({"method":"GET"}))?,
            "on" | "off" => registry::request(
                &json!({"method":"POST","kind":"enabled","enabled":action=="on"}),
            )?,
            _ => return Err("Unknown registry action".into()),
        },
        "config" => match action {
            "" | "get" => relay.call("bridge_config", &json!({"action":"get"}))?,
            "set-order" => {
                if args.params["order"].is_null() {
                    args.params["order"] = json!(args
                        .positional
                        .get(1)
                        .ok_or("Missing order")?
                        .split(',')
                        .filter(|s| !s.is_empty())
                        .collect::<Vec<_>>());
                }
                args.params["action"] = "set_order".into();
                relay.call("bridge_config", &args.params)?
            }
            _ => return Err("Unknown config action".into()),
        },
        "rewards" => {
            let file = args.params["file"]
                .as_str()
                .map(PathBuf::from)
                .unwrap_or_else(rewards::path);
            match action {
                "" | "status" => {
                    json!({"rewards":rewards::view(&file)?,"reminder":rewards::reminder_status().unwrap_or(json!({"supported":false,"registered":false}))})
                }
                "remind" => rewards::run_daily_reminder(&file)?,
                "reminder" => {
                    let mode = args
                        .positional
                        .get(1)
                        .map(String::as_str)
                        .unwrap_or("status");
                    let mut settings = rewards::view(&file)?["reminder"].clone();
                    if mode == "status" {
                        json!({"settings":settings,"task":rewards::reminder_status()?})
                    } else {
                        if !matches!(mode, "on" | "off") {
                            return Err("Expected reminder on, off, or status".into());
                        }
                        settings["enabled"] = (mode == "on").into();
                        if let Some(time) = args.params.get("time") {
                            settings["time"] = time.clone();
                        }
                        rewards::configure_reminder(
                            &file,
                            &settings,
                            &env::current_exe().map_err(|e| e.to_string())?,
                        )?
                    }
                }
                "confirm" | "clear" | "open" => rewards::change(
                    &file,
                    args.positional.get(1).ok_or("Missing platform")?,
                    action,
                )?,
                _ => return Err("Unknown rewards command".into()),
            }
        }
        "console" => {
            let port = match args.params.get("port") {
                None | Some(Value::Null) => 0u16,
                Some(Value::String(value)) => value
                    .parse::<u16>()
                    .map_err(|_| "Console port must be between 0 and 65535.")?,
                _ => return Err("Console port must be between 0 and 65535.".into()),
            };
            http_console::launch(relay, port, args.params["no-open"] != true)?;
            Value::Null
        }
        _ => return Err(format!("Unknown command: {command}")),
    };
    Ok((value, ok))
}
