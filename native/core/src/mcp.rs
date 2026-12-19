use crate::Relay;
use serde_json::{json, Value};
use std::io::{self, BufRead, Read, Write};

const MAX: usize = 8 << 20;
const HEADER: usize = 8192;

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "Invalid or oversized MCP frame")
}

fn frame(input: &mut impl BufRead) -> io::Result<Option<Vec<u8>>> {
    loop {
        let mut bytes = Vec::new();
        if input.take((MAX + 2) as u64).read_until(b'\n', &mut bytes)? == 0 {
            return Ok(None);
        }
        if bytes.pop() != Some(b'\n') || bytes.len() > MAX {
            return Err(invalid());
        }
        if bytes.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        if !bytes
            .get(..15)
            .is_some_and(|s| s.eq_ignore_ascii_case(b"content-length:"))
        {
            return Ok(Some(bytes));
        }
        if bytes.len() > HEADER + 1 || bytes.last() != Some(&b'\r') {
            return Err(invalid());
        }
        let raw = std::str::from_utf8(&bytes[15..])
            .map_err(|_| invalid())?
            .trim();
        if !raw.bytes().all(|b| b.is_ascii_digit()) {
            return Err(invalid());
        }
        let count: usize = raw.parse().map_err(|_| invalid())?;
        if !(1..=MAX).contains(&count) {
            return Err(invalid());
        }
        let mut remaining = HEADER + 3 - bytes.len();
        loop {
            bytes.clear();
            let n = input.take(remaining as u64).read_until(b'\n', &mut bytes)?;
            if !bytes.ends_with(b"\r\n") {
                return Err(invalid());
            }
            if bytes == b"\r\n" {
                break;
            }
            if bytes
                .get(..15)
                .is_some_and(|s| s.eq_ignore_ascii_case(b"content-length:"))
            {
                return Err(invalid());
            }
            remaining -= n;
        }
        bytes.resize(count, 0);
        input.read_exact(&mut bytes)?;
        return Ok(Some(bytes));
    }
}

fn dispatch(relay: &Relay, msg: Value) -> Option<Value> {
    let id = msg.get("id")?;
    let p = &msg["params"];
    let result = match msg["method"].as_str()? {
        "initialize" => json!({
            "protocolVersion":p["protocolVersion"].as_str().unwrap_or("2025-06-18"),
            "capabilities":{"tools":{"listChanged":false}},
            "serverInfo":{"name":"agent-bridge","version":env!("CARGO_PKG_VERSION")},
            "instructions":"Check bridge_agents and bridge_status before delegation. Provide verify for writes. Inspect bridge_report, changed files and independently verify results."
        }),
        "ping" => json!({}),
        "tools/list" => {
            json!({"tools":serde_json::from_str::<Value>(include_str!("../tools.json")).expect("embedded schemas")})
        }
        "tools/call" => {
            let (text, error) = match relay.call(p["name"].as_str().unwrap_or(""), &p["arguments"])
            {
                Ok(v) => (
                    format!("{v:#}"),
                    p["name"] == "bridge_wait"
                        && matches!(v["status"].as_str(), Some("failed" | "cancelled")),
                ),
                Err(e) => (e, true),
            };
            json!({"content":[{"type":"text","text":text}],"isError":error})
        }
        _ => {
            return Some(
                json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not found"}}),
            )
        }
    };
    Some(json!({"jsonrpc":"2.0","id":id,"result":result}))
}

pub fn serve(relay: &Relay, mut input: impl BufRead, out: impl Write + Send) -> io::Result<()> {
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Mutex,
    };
    let out = Mutex::new(out);
    let pending = AtomicUsize::new(0);
    let send = |v: Value| -> io::Result<()> {
        let mut w = out
            .lock()
            .map_err(|_| io::Error::other("MCP output lock"))?;
        writeln!(w, "{v}")?;
        w.flush()
    };
    std::thread::scope(|scope| loop {
        let bad = json!({"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Invalid MCP message"}});
        let msg: Value = match frame(&mut input) {
            Ok(None) => return Ok(()),
            Err(e) => {
                send(bad)?;
                return Err(e);
            }
            Ok(Some(bytes)) => match serde_json::from_slice(&bytes) {
                Ok(msg) => msg,
                Err(_) => {
                    send(bad)?;
                    continue;
                }
            },
        };
        if msg.get("id").is_none() {
            continue;
        }
        if msg["method"] == "tools/call"
            && matches!(
                msg["params"]["name"].as_str(),
                Some("bridge_wait" | "bridge_run")
            )
        {
            if pending.load(Ordering::Acquire) >= 16 {
                send(
                    json!({"jsonrpc":"2.0","id":msg["id"],"error":{"code":-32000,"message":"Too many pending waits"}}),
                )?;
                continue;
            }
            pending.fetch_add(1, Ordering::AcqRel);
            let pending = &pending;
            let send = &send;
            scope.spawn(move || {
                if let Some(value) = dispatch(relay, msg) {
                    let _ = send(value);
                }
                pending.fetch_sub(1, Ordering::AcqRel);
            });
        } else if let Some(value) = dispatch(relay, msg) {
            send(value)?
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn mixed_frames() {
        let payload = r#"{"id":"中文","method":"ping"}"#;
        let input = format!(
            "Content-Length: {}\r\n\r\n{payload}{payload}\n",
            payload.len()
        );
        let mut r = io::BufReader::with_capacity(1, input.as_bytes());
        for _ in 0..2 {
            assert_eq!(frame(&mut r).unwrap().unwrap(), payload.as_bytes())
        }
        assert!(frame(&mut r).unwrap().is_none());
    }
    #[test]
    fn ambiguous_boundary_is_fatal() {
        for input in [
            "Content-Length: 1\r\ncontent-length: 2\r\n\r\n{}",
            "Content-Length: 8388609\r\n\r\n",
            "Content-Length: 2\r\n\r\n{",
        ] {
            assert!(frame(&mut input.as_bytes()).is_err())
        }
    }
}
