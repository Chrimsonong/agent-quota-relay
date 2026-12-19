use crate::adapters::Invocation;
use serde_json::json;
use std::{
    io::{Read, Write},
    path::Path,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

#[cfg(windows)]
mod windows {
    use std::{ffi::c_void, os::windows::io::AsRawHandle, process::Child};
    type Handle = *mut c_void;
    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(attrs: Handle, name: *const u16) -> Handle;
        fn SetInformationJobObject(job: Handle, kind: u32, info: *const c_void, size: u32) -> i32;
        fn QueryInformationJobObject(
            job: Handle,
            kind: u32,
            info: *mut c_void,
            size: u32,
            returned: *mut u32,
        ) -> i32;
        fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
        fn TerminateJobObject(job: Handle, code: u32) -> i32;
        fn CloseHandle(handle: Handle) -> i32;
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
        fn GetExitCodeProcess(process: Handle, exit: *mut u32) -> i32;
        fn GetLastError() -> u32;
        fn CreateNamedPipeW(
            name: *const u16,
            open_mode: u32,
            mode: u32,
            instances: u32,
            out_size: u32,
            in_size: u32,
            timeout: u32,
            attrs: Handle,
        ) -> Handle;
    }
    pub struct Guard(Handle);
    pub fn definitely_exited(pid: u32) -> bool {
        if pid == 0 {
            return false;
        }
        let handle = unsafe { OpenProcess(0x1000, 0, pid) };
        if handle.is_null() {
            return unsafe { GetLastError() } == 87;
        }
        let mut exit = 0;
        let ok = unsafe { GetExitCodeProcess(handle, &mut exit) };
        unsafe { CloseHandle(handle) };
        ok != 0 && exit != 259
    }
    impl Guard {
        pub fn lock(key: &str) -> Result<Self, String> {
            let name: Vec<u16> = format!(r"\\.\pipe\agent-bridge-write-{key}")
                .encode_utf16()
                .chain([0])
                .collect();
            // FIRST_PIPE_INSTANCE shares the exclusion namespace with the Node host.
            let pipe = unsafe {
                CreateNamedPipeW(name.as_ptr(), 0x80003, 0, 1, 0, 0, 0, std::ptr::null_mut())
            };
            if pipe as isize == -1 {
                return Err("Workspace busy or unavailable".into());
            }
            Ok(Self(pipe))
        }
    }
    impl Drop for Guard {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
    pub struct Job(Guard);
    impl Job {
        pub fn attach(child: &Child) -> Result<Self, String> {
            let job = unsafe { CreateJobObjectW(std::ptr::null_mut(), std::ptr::null()) };
            if job.is_null() {
                return Err("Cannot create job".into());
            }
            let guard = Guard(job);
            // JOBOBJECT_EXTENDED_LIMIT_INFORMATION on Windows x64.
            #[repr(C)]
            struct Limits {
                process_time: i64,
                job_time: i64,
                flags: u32,
                min_ws: usize,
                max_ws: usize,
                active: u32,
                affinity: usize,
                priority: u32,
                scheduling: u32,
                io: [u64; 6],
                memory: [usize; 4],
            }
            let mut limits: Limits = unsafe { std::mem::zeroed() };
            limits.flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if unsafe {
                SetInformationJobObject(
                    job,
                    9,
                    (&limits as *const Limits).cast(),
                    std::mem::size_of::<Limits>() as u32,
                )
            } == 0
            {
                return Err("Cannot enforce process cleanup".into());
            }
            if unsafe { AssignProcessToJobObject(job, child.as_raw_handle()) } == 0 {
                return Err("Cannot isolate process tree".into());
            }
            Ok(Self(guard))
        }
        pub fn stop(&self) -> bool {
            unsafe {
                TerminateJobObject(self.0 .0, 1);
            }
            for _ in 0..100 {
                // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION.ActiveProcesses
                let mut data = [0u64; 6];
                if unsafe {
                    QueryInformationJobObject(
                        self.0 .0,
                        1,
                        data.as_mut_ptr().cast(),
                        48,
                        std::ptr::null_mut(),
                    )
                } == 0
                {
                    return false;
                }
                if data[5] as u32 == 0 {
                    return true;
                }
                std::thread::sleep(std::time::Duration::from_millis(20))
            }
            false
        }
    }
}
#[cfg(windows)]
pub use windows::{definitely_exited, Guard};

pub struct Output {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub cancelled: bool,
    pub truncated: bool,
}

fn drain(mut reader: impl Read, limit: usize) -> (String, bool) {
    let mut bytes = Vec::new();
    let failed = reader
        .by_ref()
        .take(limit.saturating_add(1) as u64)
        .read_to_end(&mut bytes)
        .is_err();
    let truncated = failed || bytes.len() > limit;
    bytes.truncate(limit);
    let drain_failed = std::io::copy(&mut reader, &mut std::io::sink()).is_err();
    (
        String::from_utf8_lossy(&bytes).into_owned(),
        truncated || drain_failed,
    )
}

fn is_credential_env_key(key: &str) -> bool {
    let key = key.to_ascii_uppercase();
    let parts: Vec<_> = key.split('_').collect();
    let has = |value: &str| key.contains(value);
    [
        "API_KEY",
        "API-KEY",
        "APIKEY",
        "ACCESS_KEY",
        "SECRET",
        "PASSWORD",
        "PASSWD",
        "PRIVATE_KEY",
        "PRIVATEKEY",
        "PRIVATE-KEY",
        "CREDENTIAL",
        "AUTH_TOKEN",
        "AUTHTOKEN",
        "AUTH-TOKEN",
        "ACCESS_TOKEN",
        "ACCESSTOKEN",
        "ACCESS-TOKEN",
        "REFRESH_TOKEN",
        "REFRESHTOKEN",
        "REFRESH-TOKEN",
        "SESSION_TOKEN",
        "SESSIONTOKEN",
        "SESSION-TOKEN",
        "BEARER",
    ]
    .iter()
    .any(|p| has(p))
        || parts
            .last()
            .is_some_and(|p| matches!(*p, "TOKEN" | "KEY" | "PWD"))
        || ["AWS_", "AZURE_", "GCP_", "GOOGLE_APPLICATION_"]
            .iter()
            .any(|p| key.starts_with(p))
            && ["KEY", "SECRET", "TOKEN", "CREDENTIAL", "PASSWORD"]
                .iter()
                .any(|p| has(p))
}

fn clean_child_env(cmd: &mut Command) {
    for (name, _) in std::env::vars_os() {
        if is_credential_env_key(&name.to_string_lossy()) {
            cmd.env_remove(name);
        }
    }
}

// The helper blocks on its input until the supervisor has attached the job.
pub fn helper() -> Result<i32, String> {
    let v: serde_json::Value =
        serde_json::from_reader(std::io::stdin()).map_err(|e| e.to_string())?;
    let args = v["args"]
        .as_array()
        .ok_or("Invalid args")?
        .iter()
        .map(|v| v.as_str().ok_or("Invalid argument"))
        .collect::<Result<Vec<_>, _>>()?;
    let mut cmd = Command::new(v["program"].as_str().ok_or("Missing program")?);
    clean_child_env(&mut cmd);
    cmd.args(args).stdin(Stdio::piped());
    if v["acp"].is_object() {
        let context = &v["acp"];
        let mut child = cmd
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .map_err(|e| e.to_string())?;
        let input = std::io::BufReader::new(child.stdout.take().unwrap());
        let output = child.stdin.take().unwrap();
        let outcome = crate::acp::session(
            &context["cfg"],
            context["id"].as_str().ok_or("Missing id")?,
            context["model"].as_str().ok_or("Missing model")?,
            &context["request"],
            context["prompt"].as_str().ok_or("Missing prompt")?,
            input,
            output,
        );
        let _ = child.kill();
        let _ = child.wait();
        let result =
            outcome.unwrap_or_else(|e| json!({"ok":false,"error":{"kind":"task","message":e}}));
        println!("{result}");
        return Ok(0);
    }
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    if let Some(mut input) = child.stdin.take() {
        if let Some(s) = v["stdin"].as_str() {
            let _ = input.write_all(s.as_bytes());
        }
    }
    Ok(child.wait().map_err(|e| e.to_string())?.code().unwrap_or(1))
}

#[cfg(test)]
mod env_tests {
    use super::*;
    #[test]
    fn credential_environment_is_filtered() {
        for key in [
            "GH_TOKEN",
            "OPENAI_API_KEY",
            "AWS_SECRET_ACCESS_KEY",
            "npm_token",
            "SERVICE_PASSWORD",
            "GOOGLE_APPLICATION_CREDENTIALS",
            "SOME_PWD",
        ] {
            assert!(is_credential_env_key(key), "{key}");
        }
        for key in [
            "PATH",
            "SYSTEMROOT",
            "AWS_REGION",
            "AGENT_BRIDGE_HOME",
            "AGENT_BRIDGE_HOST",
            "FAKE_ACP_PERMISSION",
        ] {
            assert!(!is_credential_env_key(key), "{key}");
        }
    }
    #[test]
    fn detects_output_truncation() {
        assert_eq!(drain("abc".as_bytes(), 3), ("abc".into(), false));
        assert_eq!(drain("abcd".as_bytes(), 3), ("abc".into(), true));
    }
}

#[cfg(windows)]
pub fn execute(
    inv: Invocation,
    cwd: &Path,
    dir: &Path,
    timeout: f64,
    limit: usize,
) -> Result<Output, String> {
    use std::os::windows::process::CommandExt;
    let mut child = Command::new(std::env::current_exe().map_err(|e| e.to_string())?)
        .arg("__exec")
        .creation_flags(0x08000000)
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let job = windows::Job::attach(&child).inspect_err(|_| {
        let _ = child.kill();
        let _ = child.wait();
    })?;
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let out = thread::spawn(move || drain(stdout, limit));
    let err = thread::spawn(move || drain(stderr, limit));
    serde_json::to_writer(
        child.stdin.take().unwrap(),
        &json!({"program":inv.program,"args":inv.args,"stdin":inv.stdin,"acp":inv.acp}),
    )
    .map_err(|e| e.to_string())?;
    let start = Instant::now();
    let mut timed_out = false;
    let mut cancelled = false;
    let code = loop {
        if let Some(exit) = child.try_wait().map_err(|e| e.to_string())? {
            break exit.code().unwrap_or(1);
        }
        cancelled = dir.join("stop-requested").is_dir();
        timed_out = start.elapsed().as_secs_f64() >= timeout;
        if timed_out || cancelled {
            if !job.stop() {
                return Err("Process tree termination unconfirmed".into());
            }
            child.wait().map_err(|e| e.to_string())?;
            break -1;
        }
        thread::sleep(Duration::from_millis(80))
    };
    if !job.stop() {
        return Err("Process tree termination unconfirmed".into());
    }
    drop(job);
    let (stdout, out_truncated) = out.join().map_err(|_| "stdout")?;
    let (stderr, err_truncated) = err.join().map_err(|_| "stderr")?;
    Ok(Output {
        code,
        stdout,
        stderr,
        truncated: out_truncated || err_truncated,
        timed_out,
        cancelled,
    })
}
