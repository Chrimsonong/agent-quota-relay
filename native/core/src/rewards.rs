use crate::storage;
use chrono::{Local, Utc};
use serde_json::{json, Value};
use std::{
    env,
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

pub const REMINDER_TASK_NAME: &str = "AgentBridge-RewardReminder";
const PLATFORM_IDS: [&str; 3] = ["workbuddy", "trae", "qoder"];

pub fn path() -> PathBuf {
    env::var_os("AGENT_BRIDGE_REWARDS_FILE")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            env::var_os("LOCALAPPDATA")
                .map(PathBuf::from)
                .unwrap_or_else(|| env::home_dir().unwrap().join("AppData/Local"))
                .join("AgentBridge/rewards.json")
        })
}

fn catalog() -> Value {
    serde_json::from_str(include_str!("../rewards.json")).expect("Reward catalog")
}

fn valid_time(value: &str) -> bool {
    value.len() == 5
        && value.as_bytes()[2] == b':'
        && chrono::NaiveTime::parse_from_str(value, "%H:%M").is_ok()
        && value
            .bytes()
            .enumerate()
            .all(|(index, byte)| index == 2 || byte.is_ascii_digit())
}

pub fn normalize_reminder(settings: &Value) -> Result<Value, String> {
    let enabled = settings["enabled"]
        .as_bool()
        .ok_or("Invalid reminder settings")?;
    let time = settings["time"]
        .as_str()
        .filter(|time| valid_time(time))
        .ok_or("Invalid reminder settings")?;
    let platforms = settings["platforms"]
        .as_array()
        .ok_or("Invalid reminder settings")?;
    let mut selected = Vec::new();
    for platform in platforms {
        let id = platform
            .as_str()
            .filter(|id| PLATFORM_IDS.contains(id))
            .ok_or("Invalid reminder settings")?;
        if !selected.contains(&id) {
            selected.push(id);
        }
    }
    Ok(json!({"enabled":enabled,"time":time,"platforms":selected}))
}

fn stored_reminder(state: &Value) -> Value {
    let reminder = &state["reminder"];
    let time = reminder["time"]
        .as_str()
        .filter(|time| valid_time(time))
        .unwrap_or("10:05");
    let mut selected = Vec::new();
    if let Some(platforms) = reminder["platforms"].as_array() {
        for platform in platforms {
            if let Some(id) = platform.as_str().filter(|id| PLATFORM_IDS.contains(id)) {
                if !selected.contains(&id) {
                    selected.push(id);
                }
            }
        }
    } else {
        selected.extend(PLATFORM_IDS);
    }
    json!({"enabled":reminder["enabled"] == true,"time":time,"platforms":selected})
}

fn initialize_state(state: &mut Value) -> Result<(), String> {
    if state.is_null() {
        *state = json!({"version":1,"days":{}});
    }
    if state["days"].is_null() {
        state["days"] = json!({});
    }
    if !state["days"].is_object() {
        return Err("Invalid days".into());
    }
    state["version"] = json!(1);
    state["reminder"] = stored_reminder(state);
    Ok(())
}

fn prune_days(state: &mut Value) {
    let minimum = (Local::now().date_naive() - chrono::Days::new(14)).to_string();
    if let Some(days) = state["days"].as_object_mut() {
        days.retain(|day, _| {
            day >= &minimum && chrono::NaiveDate::parse_from_str(day, "%Y-%m-%d").is_ok()
        });
    }
}

pub fn view(file: &Path) -> Result<Value, String> {
    let state = storage::read(file)?.unwrap_or_default();
    let day = Local::now().format("%Y-%m-%d").to_string();
    let mut items = catalog();
    for item in items.as_array_mut().unwrap() {
        let at = &state["days"][&day][item["id"].as_str().unwrap()]["confirmedAt"];
        item["confirmed"] = json!(at.is_string());
        item["confirmedAt"] = at.clone();
    }
    let reminder = stored_reminder(&state);
    Ok(json!({"day":day,"items":items,"reminder":reminder}))
}

pub fn change(file: &Path, platform: &str, action: &str) -> Result<Value, String> {
    let items = catalog();
    let item = items
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["id"] == platform)
        .ok_or("Unknown platform")?;
    match action {
        "open" => {
            let explorer = PathBuf::from(env::var_os("SystemRoot").ok_or("Missing SystemRoot")?)
                .join("explorer.exe");
            std::process::Command::new(explorer)
                .arg(item["protocol"].as_str().unwrap())
                .spawn()
                .map_err(|e| e.to_string())?;
        }
        "confirm" | "clear" => {
            let day = Local::now().format("%Y-%m-%d").to_string();
            storage::update_file(file, &file.with_added_extension("lock"), |state| {
                initialize_state(state)?;
                prune_days(state);
                let days = state["days"].as_object_mut().ok_or("Invalid days")?;
                let today = days
                    .entry(&day)
                    .or_insert(json!({}))
                    .as_object_mut()
                    .ok_or("Invalid day")?;
                if action == "confirm" {
                    today.insert(
                        platform.into(),
                        json!({"confirmedAt":Utc::now().to_rfc3339(),"by":"manual"}),
                    );
                } else {
                    today.remove(platform);
                }
                Ok(())
            })?;
        }
        _ => return Err("Unknown reward action".into()),
    }
    Ok(json!({"rewards":view(file)?}))
}

pub fn save_reminder(file: &Path, settings: &Value) -> Result<Value, String> {
    let normalized = normalize_reminder(settings)?;
    storage::update_file(file, &file.with_added_extension("lock"), |state| {
        initialize_state(state)?;
        state["reminder"] = normalized.clone();
        prune_days(state);
        Ok(())
    })?;
    Ok(normalized)
}

pub fn pending_platforms(file: &Path) -> Result<Vec<String>, String> {
    let state = storage::read(file)?.unwrap_or_default();
    let day = Local::now().format("%Y-%m-%d").to_string();
    Ok(stored_reminder(&state)["platforms"]
        .as_array()
        .expect("normalized platforms")
        .iter()
        .filter_map(|platform| {
            let id = platform.as_str()?;
            (!state["days"][&day][id]["confirmedAt"].is_string()).then(|| id.to_owned())
        })
        .collect())
}

fn quoted_file(path: &Path) -> Result<String, String> {
    let path = std::path::absolute(path).map_err(|error| error.to_string())?;
    let path = path.to_str().ok_or("Invalid reminder path")?;
    if path.contains('"')
        || path.chars().any(|ch| ch.is_ascii_control())
        || path.ends_with(['\\', '/'])
    {
        return Err("Invalid reminder path".into());
    }
    Ok(format!("\"{path}\""))
}

/// The scheduled action runs the native CLI directly with the same rewards file.
pub fn reminder_task_command(cli: &Path, file: &Path) -> Result<String, String> {
    if !cli.is_absolute() {
        return Err("Reminder CLI path must be absolute".into());
    }
    Ok(format!(
        "{} rewards remind --file {}",
        quoted_file(cli)?,
        quoted_file(file)?
    ))
}

fn scheduler_create_args(time: &str, cli: &Path, file: &Path) -> Result<Vec<String>, String> {
    if !valid_time(time) {
        return Err("Invalid reminder time".into());
    }
    Ok([
        "/Create",
        "/TN",
        REMINDER_TASK_NAME,
        "/SC",
        "DAILY",
        "/ST",
        time,
        "/TR",
        &reminder_task_command(cli, file)?,
        "/F",
        "/IT",
        "/RL",
        "LIMITED",
    ]
    .iter()
    .map(|arg| (*arg).to_owned())
    .collect())
}

fn windows_program(path: &str) -> Result<PathBuf, String> {
    if !cfg!(windows) {
        return Err("Windows reminders are only available on Windows".into());
    }
    let program = PathBuf::from(env::var_os("SystemRoot").ok_or("Missing SystemRoot")?).join(path);
    if !program.is_file() {
        return Err("Windows reminder helper is unavailable".into());
    }
    Ok(program)
}

fn run_helper(program: &Path, args: &[String]) -> Result<String, String> {
    let mut command = Command::new(program);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let mut child = command
        .spawn()
        .map_err(|_| "Could not start Windows reminder helper")?;
    let stdout = child.stdout.take().ok_or("No helper stdout")?;
    let stderr = child.stderr.take().ok_or("No helper stderr")?;
    let read = |stream: Box<dyn Read + Send>| {
        thread::spawn(move || {
            let mut bytes = Vec::new();
            let _ = stream.take(64 * 1024).read_to_end(&mut bytes);
            String::from_utf8_lossy(&bytes).into_owned()
        })
    };
    let stdout = read(Box::new(stdout));
    let stderr = read(Box::new(stderr));
    let start = Instant::now();
    let status = loop {
        if let Some(status) = child
            .try_wait()
            .map_err(|_| "Could not read reminder helper status")?
        {
            break status;
        }
        if start.elapsed() >= Duration::from_secs(20) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Windows reminder helper exceeded its timeout".into());
        }
        thread::sleep(Duration::from_millis(25));
    };
    let stdout = stdout.join().unwrap_or_default();
    let stderr = stderr.join().unwrap_or_default();
    if !status.success() {
        return Err(format!(
            "Windows reminder helper failed ({}): {}",
            status,
            stderr.trim()
        ));
    }
    Ok(stdout)
}

fn encoded_command(script: &str) -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let mut output = String::new();
    for chunk in bytes.chunks(3) {
        let first = chunk[0];
        let second = chunk.get(1).copied().unwrap_or(0);
        let third = chunk.get(2).copied().unwrap_or(0);
        output.push(ALPHABET[(first >> 2) as usize] as char);
        output.push(ALPHABET[(((first & 3) << 4) | (second >> 4)) as usize] as char);
        output.push(if chunk.len() > 1 {
            ALPHABET[(((second & 15) << 2) | (third >> 6)) as usize] as char
        } else {
            '='
        });
        output.push(if chunk.len() > 2 {
            ALPHABET[(third & 63) as usize] as char
        } else {
            '='
        });
    }
    output
}

fn powershell(script: &str) -> Result<String, String> {
    let program = windows_program("System32/WindowsPowerShell/v1.0/powershell.exe")?;
    run_helper(
        &program,
        &[
            "-NoProfile".into(),
            "-NonInteractive".into(),
            "-ExecutionPolicy".into(),
            "Bypass".into(),
            "-EncodedCommand".into(),
            encoded_command(script),
        ],
    )
}

pub fn reminder_status() -> Result<Value, String> {
    if !cfg!(windows) {
        return Ok(json!({"supported":false,"registered":false}));
    }
    // Enumerate the scheduler's root tasks rather than treating any query
    // failure (including denied access) as evidence of an absent task.
    let result = powershell(
        r#"
$ErrorActionPreference = 'Stop'
$task = Get-ScheduledTask -TaskPath '\' | Where-Object { $_.TaskName -eq 'AgentBridge-RewardReminder' }
if ($task) { Write-Output 'REGISTERED' } else { Write-Output 'MISSING' }
"#,
    )?;
    let registered = if result.lines().any(|line| line.trim() == "REGISTERED") {
        true
    } else if result.lines().any(|line| line.trim() == "MISSING") {
        false
    } else {
        return Err("Could not establish Windows reminder task status".into());
    };
    Ok(json!({"supported":true,"registered":registered}))
}

pub fn configure_reminder(file: &Path, settings: &Value, cli: &Path) -> Result<Value, String> {
    let normalized = normalize_reminder(settings)?;
    let scheduler = windows_program("System32/schtasks.exe")?;
    let enabling = normalized["enabled"] == true;
    let mut scheduler_changed = false;
    // Serialize settings and the scheduler operation against other native users.
    let result = storage::update_file(file, &file.with_added_extension("lock"), |state| {
        initialize_state(state)?;
        if enabling {
            if !cli.is_file() {
                return Err("Native reminder CLI is unavailable".into());
            }
            let args = scheduler_create_args(normalized["time"].as_str().unwrap(), cli, file)?;
            run_helper(&scheduler, &args)?;
            scheduler_changed = true;
        } else if reminder_status()?["registered"] == true {
            let args = ["/Delete", "/TN", REMINDER_TASK_NAME, "/F"]
                .iter()
                .map(|arg| (*arg).to_owned())
                .collect::<Vec<_>>();
            run_helper(&scheduler, &args)?;
            scheduler_changed = true;
        }
        state["reminder"] = normalized.clone();
        prune_days(state);
        Ok(())
    });
    if let Err(error) = result {
        if scheduler_changed {
            return Err(format!(
                "Windows reminder task changed, but settings could not be saved: {error}"
            ));
        }
        return Err(error);
    }
    let actual = reminder_status()?;
    if actual["registered"] != enabling {
        return Err("Windows reminder task registration differs from saved settings".into());
    }
    let mut response = normalized;
    response["registered"] = actual["registered"].clone();
    Ok(response)
}

pub fn toast_spec(platform: &str) -> Result<Value, String> {
    let rewards = catalog();
    let item = rewards
        .as_array()
        .expect("catalog")
        .iter()
        .find(|item| item["id"] == platform)
        .ok_or("Unknown reward platform")?;
    let app_id = match platform {
        "workbuddy" => "WorkBuddy.WorkBuddy",
        "trae" => "ByteDance.TraeCN",
        "qoder" => "com.qodercn.app",
        _ => return Err("Unknown reward platform".into()),
    };
    Ok(
        json!({"title":format!("Agent Bridge · {}",item["reminder"].as_str().unwrap()),
        "message":"点击打开官方客户端，在官方入口手动签到或领取。本工具不会自动提交。",
        "appUserModelId":app_id,"launchUri":item["protocol"]}),
    )
}

fn ps_quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}

fn toast_script(platform: &str) -> Result<String, String> {
    let spec = toast_spec(platform)?;
    // Embed the existing audited Windows helper at compile time. Scheduled
    // runs need only the installed CLI and system PowerShell.
    let helper = include_str!("../../../plugins/agent-quota-relay/src/windows-toast.ps1");
    Ok(format!(
        "& {{\n{}\n}} -Title {} -Message {} -AppUserModelId {} -LaunchUri {}",
        helper,
        ps_quote(spec["title"].as_str().unwrap()),
        ps_quote(spec["message"].as_str().unwrap()),
        ps_quote(spec["appUserModelId"].as_str().unwrap()),
        ps_quote(spec["launchUri"].as_str().unwrap())
    ))
}

pub fn run_daily_reminder(file: &Path) -> Result<Value, String> {
    if !cfg!(windows) {
        return Err("Windows notifications are only available on Windows".into());
    }
    let pending = pending_platforms(file)?;
    let mut results = Vec::new();
    for platform in &pending {
        match toast_script(platform).and_then(|script| powershell(&script)) {
            Ok(_) => {
                let mut spec = toast_spec(platform)?;
                spec["platform"] = json!(platform);
                results.push(spec);
            }
            Err(_) => {
                results.push(json!({"platform":platform,"ok":false,"error":"reminder-failed"}))
            }
        }
    }
    Ok(json!({"pending":pending,"results":results}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn confirm_clear_and_protocol_allowlist() {
        let dir = env::temp_dir().join(format!(
            "reward-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap()
        ));
        let file = dir.join("rewards.json");
        assert!(change(&file, "arbitrary://", "open").is_err());
        assert_eq!(
            change(&file, "trae", "confirm").unwrap()["rewards"]["items"][1]["confirmed"],
            true
        );
        assert_eq!(
            change(&file, "trae", "clear").unwrap()["rewards"]["items"][1]["confirmed"],
            false
        );
        std::fs::remove_file(file).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn reminder_settings_and_pending_platforms() {
        let dir = env::temp_dir().join(format!(
            "reminder-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap()
        ));
        let file = dir.join("rewards.json");
        assert_eq!(view(&file).unwrap()["reminder"]["time"], "10:05");
        let normalized = save_reminder(
            &file,
            &json!({"enabled":true,"time":"08:30","platforms":["trae","trae","qoder"]}),
        )
        .unwrap();
        assert_eq!(normalized["platforms"], json!(["trae", "qoder"]));
        assert_eq!(pending_platforms(&file).unwrap(), ["trae", "qoder"]);
        change(&file, "trae", "confirm").unwrap();
        assert_eq!(pending_platforms(&file).unwrap(), ["qoder"]);
        assert_eq!(view(&file).unwrap()["reminder"], normalized);
        for time in ["24:00", "12:60", "8:30", "08:3x"] {
            assert!(
                normalize_reminder(&json!({"enabled":true,"time":time,"platforms":[]})).is_err()
            );
        }
        assert!(normalize_reminder(
            &json!({"enabled":true,"time":"08:30","platforms":["unknown"]})
        )
        .is_err());
        std::fs::remove_file(file).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn task_and_toast_specs_are_native_and_allowlisted() {
        let root = env::temp_dir().join("Agent Bridge");
        let cli = root.join("agent-bridge.exe");
        let state = root.join("rewards.json");
        let command = reminder_task_command(&cli, &state).unwrap();
        assert!(command.contains("\" rewards remind --file \""));
        assert!(!command.contains(".mjs"));
        let args = scheduler_create_args("10:05", &cli, &state).unwrap();
        assert!(args
            .windows(2)
            .any(|pair| pair == ["/TN", REMINDER_TASK_NAME]));
        assert!(args.windows(2).any(|pair| pair == ["/RL", "LIMITED"]));
        assert_eq!(
            toast_spec("workbuddy").unwrap()["launchUri"],
            "workbuddy://home"
        );
        assert_eq!(
            toast_spec("trae").unwrap()["appUserModelId"],
            "ByteDance.TraeCN"
        );
        assert_eq!(
            toast_spec("qoder").unwrap()["appUserModelId"],
            "com.qodercn.app"
        );
        assert!(toast_script("unknown").is_err());
        assert!(toast_script("workbuddy").unwrap().contains("Show($toast)"));
        assert_eq!(encoded_command("A"), "QQA=");
    }
}
