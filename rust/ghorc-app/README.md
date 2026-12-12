# ghorc-app

The desktop window of ghorc (Tauri 2): tray icon, toasts and screens. Plan: `docs/v2/window-plan.md`.

Build tool: `tauri-cli` **2.13.0** (the CI job `app` pins the same version).

```
cargo install tauri-cli --version 2.13.0 --locked
cargo build -p ghorc-app --release          # the exe, no installer
cargo tauri build --no-bundle               # the same through the Tauri CLI, from this directory
```

`ghorc-app --tray` starts with the window hidden. All text of the window is in `ui/strings.json`.
The cargo feature `measure` adds the temporary `probe` command used by `xp/app-measure.ps1`.
