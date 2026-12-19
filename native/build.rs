fn main() {
    use std::{fs, path::Path};
    let renderer = Path::new("../desktop/src/renderer");
    let ui = Path::new("gen/web");
    println!("cargo:rerun-if-changed={}", renderer.display());
    println!("cargo:rerun-if-changed=src/bridge.js");
    fs::create_dir_all(ui.join("styles")).unwrap();
    for file in ["app.mjs", "styles/app.css", "styles/tokens.css"] {
        fs::copy(renderer.join(file), ui.join(file)).unwrap();
    }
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
    script.push_str(
        &source[source.find("function hostRoute(").unwrap()..]
            .replace("if (!token)", "if (!window.__TAURI__)"),
    );
    fs::write(ui.join("assets/app.mjs"), script).unwrap();
    tauri_build::build()
}
