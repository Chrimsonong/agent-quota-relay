fn main() {
    use std::{fs, path::Path};
    let renderer = Path::new("../desktop/src/renderer");
    let ui = Path::new("gen/web");
    println!("cargo:rerun-if-changed={}", renderer.display());
    println!("cargo:rerun-if-changed=src/bridge.js");
    fs::create_dir_all(ui.join("styles")).unwrap();
    fs::copy(renderer.join("styles/tokens.css"), ui.join("styles/tokens.css")).unwrap();
    let panel_css = fs::read_to_string(renderer.join("styles/app.css")).unwrap();
    fs::write(
        ui.join("styles/app.css"),
        format!("{panel_css}\n.panel {{ background: #f2f2f7; }}\n"),
    )
    .unwrap();
    let renderer_app = fs::read_to_string(renderer.join("app.mjs"))
        .unwrap()
        .replace(
            "  if (run.hasCandidateReport) what.append(el('small', '', ' · 有报告'));",
            "  if (run.hasCandidateReport) what.append(el('small', '', ' · 有报告'));\n  if (run.autoFallbackUsed) what.append(el('small', '', ` · 自动接力 ${run.autoFallbackUsed} 次`));",
        )
        .replace(
            "  const controls = [summary, meta];",
            "  const controls = [summary, meta];\n  if (detail?.autoFallbackUsed) controls.push(el('p', 'dialog-hint', `自动接力 ${detail.autoFallbackUsed} 次`));",
        );
    assert_eq!(renderer_app.matches("自动接力").count(), 2);
    fs::write(ui.join("app.mjs"), renderer_app).unwrap();
    fs::copy("src/bridge.js", ui.join("bridge.js")).unwrap();
    let html = fs::read_to_string(renderer.join("index.html"))
        .unwrap()
        .replace(
            "connect-src 'none'",
            "connect-src ipc: http://ipc.localhost",
        )
        .replace(
            "<script type=\"module\"",
            "<script src=\"bridge.js\"></script>\n<script type=\"module\"",
        );
    fs::write(ui.join("index.html"), html).unwrap();
    let console = Path::new("../plugins/agent-quota-relay/server/console");
    println!("cargo:rerun-if-changed={}", console.display());
    println!("cargo:rerun-if-changed=src/console.js");
    fs::create_dir_all(ui.join("assets")).unwrap();
    fs::copy(console.join("index.html"), ui.join("console.html")).unwrap();
    fs::copy(
        console.join("vendor/tabler.min.css"),
        ui.join("assets/tabler.min.css"),
    )
    .unwrap();
    fs::copy(console.join("style.css"), ui.join("assets/style.css")).unwrap();
    let source = fs::read_to_string(console.join("app.mjs")).unwrap();
    let mut script = source[..source.find("const fragment =").unwrap()].to_owned();
    script.push_str(
        &source[source.find("const state =").unwrap()..source.find("async function api(").unwrap()],
    );
    script.push_str(include_str!("src/console.js"));
    let console_tail = source[source.find("function hostRoute(").unwrap()..]
        .replace("if (!token)", "if (!window.__TAURI__)")
        .replace(
            "      if (detail.errorKind) lines.push(ERRORS[detail.errorKind] || '未知原因');",
            "      if (detail.errorKind) lines.push(ERRORS[detail.errorKind] || '未知原因');\n      if (detail.autoFallbackUsed) lines.push(`自动接力 ${detail.autoFallbackUsed} 次`);",
        )
        .replace(
            "        capabilities: { read: readCap.checked, write: writeCap.checked },",
            "        capabilities: { read: readCap.checked, write: writeCap.checked, ...(definition?.capabilities?.readIsolation ? { readIsolation: definition.capabilities.readIsolation } : {}) },",
        );
    assert!(console_tail.contains("自动接力"));
    assert!(console_tail.contains("definition?.capabilities?.readIsolation"));
    script.push_str(&console_tail);
    fs::write(ui.join("assets/app.mjs"), script).unwrap();
    tauri_build::build()
}
