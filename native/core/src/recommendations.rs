use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::{json, Value};
use std::{collections::HashSet, fs, io::ErrorKind, path::Path};

const RECENT_LIMIT: usize = 60;
const RECENT_MS: i64 = 30 * 24 * 60 * 60 * 1000;
const MIN_SAMPLE: usize = 3;
const CANDIDATE_REPORT_LIMIT: usize = 20_000;

fn valid_id(value: &str, max: usize, dots: bool) -> bool {
    value.len() <= max
        && value
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && value.bytes().all(|byte| {
            let alphanumeric = if dots {
                byte.is_ascii_lowercase() || byte.is_ascii_digit()
            } else {
                byte.is_ascii_alphanumeric()
            };
            alphanumeric || matches!(byte, b'-' | b'_') || (dots && byte == b'.')
        })
}

fn string_value(value: &Value, limit: usize) -> Value {
    value
        .as_str()
        .filter(|value| {
            value.encode_utf16().count() <= limit && !value.chars().any(|ch| ch.is_ascii_control())
        })
        .map_or(Value::Null, |text| json!(text))
}

fn timestamp(value: &Value) -> Value {
    value
        .as_str()
        .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
        .map_or(Value::Null, |time| {
            json!(time
                .with_timezone(&Utc)
                .to_rfc3339_opts(SecondsFormat::Millis, true))
        })
}

fn allowed(value: &Value, choices: &[&str], fallback: Value) -> Value {
    value
        .as_str()
        .filter(|value| choices.contains(value))
        .map_or(fallback, |text| json!(text))
}

fn count_checks(checks: &Value) -> Value {
    let list = checks.as_array().map(Vec::as_slice).unwrap_or(&[]);
    json!({"passed":list.iter().filter(|check| check["ok"]==true).count(),"total":list.len()})
}

fn error_kind(error: &Value) -> Value {
    if error.is_null() {
        return Value::Null;
    }
    allowed(
        &error["kind"],
        &[
            "auth",
            "env",
            "quota",
            "timeout",
            "verify",
            "task",
            "policy",
            "transient",
            "input",
            "busy",
            "permission_denied",
            "cancelled",
            "stop_unconfirmed",
            "workspace_recovery",
        ],
        json!("unknown"),
    )
}

fn summarize_attempt(attempt: &Value, details: bool) -> Value {
    let candidate = attempt["result"]["text"]
        .as_str()
        .filter(|text| attempt["status"] == "failed" && !text.trim().is_empty());
    let mut summary = json!({
        "adapter":attempt["adapter"].as_str().filter(|id|valid_id(id,64,true)),
        "model":string_value(&attempt["model"],256),
        "status":allowed(&attempt["status"],&["running","ok","failed"],json!("unknown")),
        "durationMs":attempt["durationMs"].as_f64().filter(|value| value.is_finite() && *value>=0.0),
        "verification":count_checks(&attempt["verify"]),
        "errorKind":error_kind(&attempt["error"]),
        "hasCandidateReport":candidate.is_some()
    });
    if details {
        if let Some(text) = candidate {
            let mut report = String::new();
            let mut length = 0;
            for ch in text.chars() {
                length += ch.len_utf16();
                if length > CANDIDATE_REPORT_LIMIT {
                    break;
                }
                report.push(ch);
            }
            summary["candidateReport"] = json!(report);
        }
    }
    summary
}

pub fn summarize(run: &Value, id: &str, include_candidate_report: bool) -> Value {
    let attempts: Vec<_> = run["attempts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|attempt| !attempt.is_null())
        .map(|attempt| summarize_attempt(attempt, include_candidate_report))
        .collect();
    let last = attempts
        .iter()
        .rev()
        .find(|attempt| {
            attempt["adapter"] == run["result"]["adapter"]
                && attempt["model"] == run["result"]["model"]
                && attempt["status"] == "ok"
        })
        .or_else(|| attempts.last())
        .unwrap_or(&Value::Null);
    let active = run["status"] == "starting" || run["status"] == "running";
    let phase = run["progress"]["phase"]
        .as_str()
        .and_then(|phase| match phase {
            "preflight" | "execution" | "verification" | "evidence" => Some(phase),
            "agent" => Some("execution"),
            "verify" => Some("verification"),
            _ => None,
        });
    let progress = if active {
        phase.map_or(Value::Null,|phase| {
            let mut value = json!({"phase":phase,"lastActivityAt":timestamp(&run["progress"]["lastActivityAt"]),
                "deadlineAt":timestamp(&run["progress"]["deadlineAt"])});
            if let Some(activity)=run["progress"]["agentActivity"].as_str().filter(|activity|
                ["thinking","reading","editing","checking","command","replying"].contains(activity)) {
                value["agentActivity"]=json!(activity);
            }
            value
        })
    } else {
        Value::Null
    };
    let updated = ["updatedAt", "finishedAt", "createdAt"]
        .iter()
        .find_map(|field| {
            run[*field]
                .as_str()
                .filter(|value| !value.is_empty())
                .map(|_| &run[*field])
        })
        .unwrap_or(&Value::Null);
    let mut error = error_kind(&run["error"]);
    if error.is_null() {
        error = last["errorKind"].clone();
    }
    json!({
        "id":id,"mode":if run["request"]["mode"]=="read" {"read"} else {"write"},
        "status":allowed(&run["status"],&["starting","running","succeeded","failed","interrupted","queued","cancelled"],json!("unknown")),
        "adapter":last["adapter"],"model":last["model"],"durationMs":last["durationMs"],
        "updatedAt":timestamp(updated),"verification":last.get("verification").cloned().unwrap_or_else(||count_checks(&run["verify"])),
        "errorKind":error,"stageId":string_value(&run["request"]["stage"]["id"],80),
        "hasCandidateReport":attempts.iter().any(|attempt|attempt["hasCandidateReport"]==true),
        "canCancel":active && run["controlVersion"]==1 && run["stop"].is_null(),
        "stopState":allowed(&run["stop"]["state"],&["requested","confirmed","unconfirmed"],Value::Null),
        "progress":progress,"changedDuringRunCount":run["evidence"]["summary"]["changedDuringRun"].as_array().map(Vec::len),
        "autoFallbackUsed":run["autoFallback"]["used"].as_u64().map_or(Value::Null, |used| json!(used)),
        "attempts":attempts
    })
}

/// Sanitized, bounded console details. Never return the run request, cwd,
/// arbitrarily formed progress fields, raw process logs or candidate output by default.
pub fn read_run(
    home: &Path,
    id: &str,
    include_candidate_report: bool,
) -> Result<Option<Value>, String> {
    if !valid_id(id, 120, false) {
        return Ok(None);
    }
    let root = home.join("runs");
    let dir = root.join(id);
    let path = dir.join("run.json");
    let metadata = |path: &Path| match fs::symlink_metadata(path) {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    };
    if !metadata(&root)?.is_some_and(|meta| meta.is_dir())
        || !metadata(&dir)?.is_some_and(|meta| meta.is_dir())
        || !metadata(&path)?.is_some_and(|meta| meta.is_file())
    {
        return Ok(None);
    }
    let root = root.canonicalize().map_err(|error| error.to_string())?;
    let dir = dir.canonicalize().map_err(|error| error.to_string())?;
    let real = path.canonicalize().map_err(|error| error.to_string())?;
    if dir.parent() != Some(root.as_path())
        || real.parent() != Some(dir.as_path())
        || dir.file_name().and_then(|name| name.to_str()) != Some(id)
    {
        return Ok(None);
    }
    let Some(run) = crate::storage::read(&real)? else {
        return Ok(None);
    };
    if run["id"] != id {
        return Ok(None);
    }
    Ok(Some(summarize(&run, id, include_candidate_report)))
}

pub fn recent_run_ids(home: &Path) -> Result<Vec<String>, String> {
    let entries = match fs::read_dir(home.join("runs")) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.to_string()),
    };
    let mut ids = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| error.to_string())?;
        if !entry
            .file_type()
            .map_err(|error| error.to_string())?
            .is_dir()
        {
            continue;
        }
        if let Ok(id) = entry.file_name().into_string() {
            if valid_id(&id, 120, false) {
                ids.push(id);
            }
        }
    }
    ids.sort();
    Ok(ids)
}

pub fn recent_runs(home: &Path) -> Result<Vec<Value>, String> {
    let ids = recent_run_ids(home)?;
    let mut runs = Vec::new();
    for id in ids.iter().rev().take(RECENT_LIMIT) {
        if let Some(run) = read_run(home, id, false)? {
            runs.push(run);
        }
    }
    runs.sort_by(|left, right| right["updatedAt"].as_str().cmp(&left["updatedAt"].as_str()));
    Ok(runs)
}

struct Group {
    adapter: String,
    model: String,
    samples: usize,
    passed: usize,
    times: Vec<f64>,
}

fn median(times: &mut [f64]) -> Option<f64> {
    if times.is_empty() {
        return None;
    }
    times.sort_by(f64::total_cmp);
    let middle = times.len() / 2;
    Some(if times.len() % 2 == 1 {
        times[middle]
    } else {
        ((times[middle - 1] + times[middle]) / 2.0).round()
    })
}

pub fn recommend_from_runs(
    runs: &[Value],
    adapters: &[Value],
    mode: &str,
    now_ms: i64,
) -> Option<Value> {
    if !matches!(mode, "read" | "write") {
        return None;
    }
    let eligible: HashSet<_> = adapters
        .iter()
        .filter(|adapter| {
            adapter["ready"] == true && (mode != "read" || adapter["capabilities"]["read"] != false)
        })
        .filter_map(|adapter| adapter["id"].as_str())
        .collect();
    let mut groups = Vec::<Group>::new();
    for run in runs {
        if run["mode"] != mode
            || run["stopState"] == "unconfirmed"
            || !matches!(run["status"].as_str(), Some("succeeded" | "failed"))
        {
            continue;
        }
        if !run["updatedAt"]
            .as_str()
            .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
            .is_some_and(|time| time.timestamp_millis() >= now_ms.saturating_sub(RECENT_MS))
        {
            continue;
        }
        let mut seen = HashSet::new();
        for attempt in run["attempts"].as_array().into_iter().flatten().rev() {
            let (Some(adapter), Some(model)) =
                (attempt["adapter"].as_str(), attempt["model"].as_str())
            else {
                continue;
            };
            if model.is_empty()
                || !eligible.contains(adapter)
                || !matches!(attempt["status"].as_str(), Some("ok" | "failed"))
                || !seen.insert((adapter, model))
            {
                continue;
            }
            let index = groups
                .iter()
                .position(|group| group.adapter == adapter && group.model == model)
                .unwrap_or_else(|| {
                    groups.push(Group {
                        adapter: adapter.into(),
                        model: model.into(),
                        samples: 0,
                        passed: 0,
                        times: Vec::new(),
                    });
                    groups.len() - 1
                });
            let group = &mut groups[index];
            group.samples += 1;
            let total = attempt["verification"]["total"].as_u64();
            let passed = attempt["verification"]["passed"].as_u64();
            if attempt["status"] == "ok"
                && passed == total
                && total.is_some_and(|total| total > 0 || mode == "read")
            {
                group.passed += 1;
                if let Some(time) = attempt["durationMs"]
                    .as_f64()
                    .filter(|time| time.is_finite() && *time >= 0.0)
                {
                    group.times.push(time);
                }
            }
        }
    }
    let mut candidates: Vec<_> = groups
        .into_iter()
        .filter(|group| group.samples >= MIN_SAMPLE && group.passed > 0)
        .map(|mut group| {
            let median = median(&mut group.times);
            (group, median)
        })
        .collect();
    candidates.sort_by(|(a, a_median), (b, b_median)| {
        (b.passed * a.samples)
            .cmp(&(a.passed * b.samples))
            .then_with(|| b.samples.cmp(&a.samples))
            .then_with(|| {
                a_median
                    .unwrap_or(f64::INFINITY)
                    .total_cmp(&b_median.unwrap_or(f64::INFINITY))
            })
    });
    let (best, median) = candidates.first()?;
    Some(
        json!({"adapter":best.adapter,"model":best.model,"samples":best.samples,"passed":best.passed,
        "medianMs":median,"reason":format!("本主控近 30 天同类任务，{}/{} 次成功，按成功率、样本量及耗时排序。",best.passed,best.samples)}),
    )
}

pub fn recommendations(home: &Path, adapters: &[Value]) -> Result<Value, String> {
    let runs = recent_runs(home)?;
    let now = Utc::now().timestamp_millis();
    Ok(
        json!({"read":recommend_from_runs(&runs,adapters,"read",now),"write":recommend_from_runs(&runs,adapters,"write",now)}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    fn attempt(
        adapter: &str,
        model: &str,
        status: &str,
        total: u64,
        passed: u64,
        time: u64,
    ) -> Value {
        json!({"adapter":adapter,"model":model,"status":status,"verification":{"passed":passed,"total":total},"durationMs":time})
    }

    #[test]
    fn recommendation_counts_last_attempt_per_run_and_verified_write() {
        let now = Utc::now();
        let mut runs = Vec::new();
        for n in 0..3 {
            runs.push(json!({"mode":"read","status":"succeeded","updatedAt":now.to_rfc3339(),
                "attempts":[attempt("qoder","q1","failed",0,0,100),attempt("qoder","q1","ok",0,0,1000+n),
                    attempt("trae","m","ok",0,0,2000+n)]}));
        }
        let adapters = vec![
            json!({"id":"qoder","ready":true,"capabilities":{"read":true}}),
            json!({"id":"trae","ready":true,"capabilities":{"read":true}}),
        ];
        let result = recommend_from_runs(&runs, &adapters, "read", now.timestamp_millis()).unwrap();
        assert_eq!(result["adapter"], "qoder");
        assert_eq!(result["samples"], 3);
        assert_eq!(result["passed"], 3);
        assert_eq!(result["medianMs"].as_f64(), Some(1001.0));
        for run in &mut runs {
            run["mode"] = json!("write");
        }
        assert!(recommend_from_runs(&runs, &adapters, "write", now.timestamp_millis()).is_none());
        for run in &mut runs {
            run["attempts"][1]["verification"] = json!({"total":1,"passed":1});
        }
        assert_eq!(
            recommend_from_runs(&runs, &adapters, "write", now.timestamp_millis()).unwrap()
                ["adapter"],
            "qoder"
        );
        runs[0]["stopState"] = json!("unconfirmed");
        assert!(recommend_from_runs(&runs, &adapters, "write", now.timestamp_millis()).is_none());
    }

    #[test]
    fn sanitized_history_excludes_candidate_bodies_by_default() {
        let root = std::env::temp_dir().join(format!(
            "history-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap()
        ));
        let dir = root.join("runs/run-1");
        fs::create_dir_all(&dir).unwrap();
        let raw = json!({"id":"run-1","request":{"mode":"read","cwd":"private path","task":"private prompt"},
            "status":"failed","updatedAt":"2026-12-18T08:00:00Z",
            "attempts":[{"adapter":"qoder","model":"q1","status":"failed","durationMs":1000,
                "result":{"text":"候选失败详情"},"error":{"kind":"verify","message":"private failure"}}]});
        let path = dir.join("run.json");
        fs::write(&path, raw.to_string()).unwrap();
        let runs = recent_runs(&root).unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0]["hasCandidateReport"], true);
        assert!(runs[0]["attempts"][0].get("candidateReport").is_none());
        assert!(!runs[0].to_string().contains("private"));
        let detail = read_run(&root, "run-1", true).unwrap().unwrap();
        assert_eq!(detail["attempts"][0]["candidateReport"], "候选失败详情");
        assert!(read_run(&root, "../run-1", true).unwrap().is_none());
        fs::remove_file(path).unwrap();
        fs::remove_dir(dir).unwrap();
        fs::remove_dir(root.join("runs")).unwrap();
        fs::remove_dir(root).unwrap();
    }
}
