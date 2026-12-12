fn main() {
    // Listed here, the commands of the app need their `allow-*` in capabilities/main.json.
    let commands = tauri_build::AppManifest::new().commands(&["rpc", "copy_plain", "update"]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(commands))
        .expect("tauri build");
}
