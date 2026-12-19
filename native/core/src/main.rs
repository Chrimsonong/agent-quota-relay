mod cli;
use relay_core::{mcp, Relay};
use std::{env, io, process::ExitCode};

fn main() -> ExitCode {
    let relay = Relay::from_env();
    let mut args = env::args().skip(1);
    let command = args.next().unwrap_or_else(|| "status".into());
    let result = match command.as_str() {
        "--version" | "version" => {
            println!("{}", env!("CARGO_PKG_VERSION"));
            return ExitCode::SUCCESS;
        }
        "--help" | "-h" | "help" => {
            println!("Agent Quota Relay\ncommands: status, run, run-status, wait, cancel, report, smoke, doctor, config, agents, controllers, registry, rewards, console, mcp");
            return ExitCode::SUCCESS;
        }
        "__exec" => match relay_core::process::helper() {
            Ok(code) => std::process::exit(code),
            Err(e) => Err(e),
        },
        "__worker" => relay
            .worker(&args.next().unwrap_or_default())
            .map(|_| (serde_json::Value::Null, true)),
        "mcp" => mcp::serve(&relay, io::stdin().lock(), io::stdout())
            .map(|_| (serde_json::Value::Null, true))
            .map_err(|e| e.to_string()),
        _ => cli::execute(&relay, &command, args),
    };
    match result {
        Ok((value, ok)) => {
            if !value.is_null() {
                println!("{value:#}")
            }
            if ok {
                ExitCode::SUCCESS
            } else {
                ExitCode::FAILURE
            }
        }
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}
