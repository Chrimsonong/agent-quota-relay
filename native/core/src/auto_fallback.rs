use serde_json::{json, Value};

pub const READ_ISOLATION_LEVELS: [&str; 4] = ["none", "prompt", "permission", "sandbox"];
pub const ENFORCED_READ_ISOLATION: [&str; 2] = ["permission", "sandbox"];
pub const AUTO_FALLBACK_ERROR_KINDS: [&str; 4] = ["timeout", "task", "quota", "transient"];
pub const MAX_AUTO_FALLBACKS: u64 = 3;

/// Normalize the automatic fallback cap (0-3). Invalid values fall back to the
/// configured default, matching the legacy JavaScript policy boundary.
pub fn normalize_max_auto_fallbacks(value: Option<&Value>, fallback: u64) -> u64 {
    let Some(value) = value else {
        return fallback;
    };
    let number = match value {
        Value::Null => return fallback,
        Value::Bool(value) => {
            if *value {
                1.0
            } else {
                0.0
            }
        }
        Value::Number(value) => value.as_f64().unwrap_or(f64::NAN),
        Value::String(value) => {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                0.0
            } else {
                trimmed.parse::<f64>().unwrap_or(f64::NAN)
            }
        }
        _ => return fallback,
    };
    if !number.is_finite()
        || number < 0.0
        || number.fract() != 0.0
        || number > 9_007_199_254_740_991.0
    {
        return fallback;
    }
    (number as u64).min(MAX_AUTO_FALLBACKS)
}

pub struct FallbackInput<'a> {
    pub request: &'a Value,
    pub adapter: &'a Value,
    pub error_kind: &'a str,
    pub process_stopped: bool,
    pub output_complete: bool,
    pub evidence_clean: bool,
    pub no_access_block: bool,
    pub used: u64,
    pub remaining_candidates: &'a [String],
}

/// Evaluate whether a launched read-only attempt may advance to the next
/// candidate adapter. The default remains fail-closed; write runs and staged
/// runs never qualify.
pub fn evaluate(input: &FallbackInput<'_>) -> Value {
    let request = input.request;
    let max = request["maxAutoFallbacks"].as_u64().unwrap_or(0);
    let gates = json!({
        "enabled": request["autoFallback"] == true && request["mode"] == "read"
            && request.get("stage").is_none_or(Value::is_null),
        "errorKind": AUTO_FALLBACK_ERROR_KINDS.contains(&input.error_kind),
        "readIsolation": input.adapter["capabilities"]["readIsolation"]
            .as_str()
            .is_some_and(|level| ENFORCED_READ_ISOLATION.contains(&level)),
        "processStopped": input.process_stopped,
        "outputComplete": input.output_complete,
        "evidenceClean": input.evidence_clean,
        "noAccessBlock": input.no_access_block,
        "budget": input.used < max,
        "hasCandidate": !input.remaining_candidates.is_empty(),
    });
    let failed = [
        (
            "enabled",
            "automatic fallback is disabled or this is not a read run",
        ),
        (
            "errorKind",
            "error kind is not eligible for automatic fallback",
        ),
        (
            "readIsolation",
            "the adapter does not declare enforced read isolation",
        ),
        (
            "processStopped",
            "process tree exit was not confirmed; inspect the workspace before retrying",
        ),
        (
            "outputComplete",
            "output evidence was truncated; complete permission evidence is unavailable",
        ),
        (
            "evidenceClean",
            "workspace evidence is not clean; inspect changes before retrying",
        ),
        (
            "noAccessBlock",
            "access was denied or the adapter requested more paths; fix the brief before retrying",
        ),
        (
            "budget",
            "the automatic fallback or attempt limit was reached",
        ),
        ("hasCandidate", "no later candidate remains"),
    ]
    .into_iter()
    .find(|(key, _)| gates[*key] != true);
    let allowed = failed.is_none();
    let (reason, next_candidate) = match failed {
        Some((key, reason)) => {
            let reason = if key == "errorKind" {
                format!(
                    "error kind '{}' is not eligible for automatic fallback",
                    if input.error_kind.is_empty() {
                        "unknown"
                    } else {
                        input.error_kind
                    }
                )
            } else {
                reason.to_owned()
            };
            (reason, Value::Null)
        }
        None => (
            "clean read-only attempt; continuing with the next candidate".to_owned(),
            json!(input.remaining_candidates[0]),
        ),
    };
    json!({
        "allowed": allowed,
        "reason": reason,
        "gates": gates,
        "nextCandidate": next_candidate,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn adapter(level: &str) -> Value {
        json!({"capabilities":{"read":true,"write":true,"readIsolation":level}})
    }

    fn request() -> Value {
        json!({"mode":"read","autoFallback":true,"maxAutoFallbacks":1})
    }

    fn input<'a>(
        request: &'a Value,
        adapter: &'a Value,
        remaining: &'a [String],
    ) -> FallbackInput<'a> {
        FallbackInput {
            request,
            adapter,
            error_kind: "task",
            process_stopped: true,
            output_complete: true,
            evidence_clean: true,
            no_access_block: true,
            used: 0,
            remaining_candidates: remaining,
        }
    }

    #[test]
    fn clean_read_only_failure_qualifies_and_names_next_candidate() {
        let request = request();
        let adapter = adapter("sandbox");
        let remaining = vec!["qoder".to_owned()];
        let decision = evaluate(&input(&request, &adapter, &remaining));
        assert_eq!(decision["allowed"], true);
        assert_eq!(decision["nextCandidate"], "qoder");
        assert_eq!(decision["gates"]["errorKind"], true);
    }

    #[test]
    fn switch_mode_and_stage_gate_every_fallback() {
        let adapter = adapter("permission");
        let remaining = vec!["qoder".to_owned()];
        for (key, value, expected) in [
            ("autoFallback", json!(false), "enabled"),
            ("mode", json!("write"), "enabled"),
            (
                "stage",
                json!({"id":"s1","baseline":"a".repeat(40)}),
                "enabled",
            ),
        ] {
            let mut request = request();
            request[key] = value;
            let decision = evaluate(&input(&request, &adapter, &remaining));
            assert_eq!(decision["allowed"], false);
            assert_eq!(decision["gates"][expected], false);
        }
    }

    #[test]
    fn only_recoverable_error_kinds_qualify() {
        let request = request();
        let adapter = adapter("sandbox");
        let remaining = vec!["qoder".to_owned()];
        for kind in AUTO_FALLBACK_ERROR_KINDS {
            let mut value = input(&request, &adapter, &remaining);
            value.error_kind = kind;
            assert_eq!(evaluate(&value)["allowed"], true, "{kind}");
        }
        for kind in [
            "auth",
            "env",
            "verify",
            "policy",
            "permission_denied",
            "cancelled",
        ] {
            let mut value = input(&request, &adapter, &remaining);
            value.error_kind = kind;
            let decision = evaluate(&value);
            assert_eq!(decision["allowed"], false, "{kind}");
            assert_eq!(decision["gates"]["errorKind"], false, "{kind}");
        }
    }

    #[test]
    fn only_enforced_read_isolation_qualifies() {
        let request = request();
        let remaining = vec!["qoder".to_owned()];
        for level in ["none", "prompt"] {
            let decision = evaluate(&input(&request, &adapter(level), &remaining));
            assert_eq!(decision["allowed"], false, "{level}");
            assert_eq!(decision["gates"]["readIsolation"], false, "{level}");
        }
        for level in ENFORCED_READ_ISOLATION {
            assert_eq!(
                evaluate(&input(&request, &adapter(level), &remaining))["allowed"],
                true,
                "{level}"
            );
        }
    }

    #[test]
    fn process_evidence_access_budget_and_candidates_block_fallback() {
        let request = request();
        let adapter = adapter("sandbox");
        let remaining = vec!["qoder".to_owned()];
        let mut value = input(&request, &adapter, &remaining);
        value.process_stopped = false;
        assert_eq!(evaluate(&value)["gates"]["processStopped"], false);
        let mut value = input(&request, &adapter, &remaining);
        value.output_complete = false;
        assert_eq!(evaluate(&value)["gates"]["outputComplete"], false);
        let mut value = input(&request, &adapter, &remaining);
        value.evidence_clean = false;
        assert_eq!(evaluate(&value)["gates"]["evidenceClean"], false);
        let mut value = input(&request, &adapter, &remaining);
        value.no_access_block = false;
        assert_eq!(evaluate(&value)["gates"]["noAccessBlock"], false);
        let mut value = input(&request, &adapter, &remaining);
        value.used = 1;
        assert_eq!(evaluate(&value)["gates"]["budget"], false);
        assert_eq!(
            evaluate(&input(&request, &adapter, &[]))["gates"]["hasCandidate"],
            false
        );
    }

    #[test]
    fn fallback_caps_are_normalized_and_clamped() {
        assert_eq!(normalize_max_auto_fallbacks(None, 1), 1);
        assert_eq!(normalize_max_auto_fallbacks(Some(&json!(null)), 2), 2);
        assert_eq!(normalize_max_auto_fallbacks(Some(&json!(0)), 1), 0);
        assert_eq!(normalize_max_auto_fallbacks(Some(&json!(2)), 1), 2);
        assert_eq!(normalize_max_auto_fallbacks(Some(&json!("3")), 1), 3);
        assert_eq!(normalize_max_auto_fallbacks(Some(&json!(9)), 1), 3);
        for invalid in [json!(-1), json!(1.5), json!("bad"), json!(true)] {
            let expected = if invalid == json!(true) { 1 } else { 2 };
            assert_eq!(
                normalize_max_auto_fallbacks(Some(&invalid), 2),
                expected,
                "{invalid}"
            );
        }
    }
}
