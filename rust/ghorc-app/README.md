# ghorc-app

![ghorc](icons/logo.png)

The desktop window of ghorc (Tauri 2): tray icon, toasts and screens. Plan: `docs/v2/window-plan.md`.

Build tool: `tauri-cli` **2.13.0** (the CI job `app` pins the same version).

```
cargo install tauri-cli --version 2.13.0 --locked
cargo build -p ghorc-app --release          # the exe, no installer
cargo tauri build --no-bundle               # the same through the Tauri CLI, from this directory
npm run installer   # from the repository root: the NSIS installer with the service (rust/target/release/bundle/nsis)
```

The icons are drawn as SVG in `icons/src`; `npm run icons` (repository root) makes every icon file from them.

`ghorc-app --tray` starts with the window hidden. All text of the window is in `ui/strings.ru.json` and `ui/strings.en.json` (same keys); the language is that of
Windows unless chosen on the setup screen. After a change of an `installer.*` string run `node nsis-strings.mjs`.
The journal is `ghorc-app.log` in `GHORC_HOME` (default `%LOCALAPPDATA%\ghorc`); with `GHORC_APP_TRACE`
set it has a line for every `rpc`.

A release is built with `npm run installer` only: without its `--config` the installer holds no `ghorc.exe` and `ghorcd.exe`; `node scripts/check-installer.cjs
<setup.exe>` (7-Zip) checks its files. Before it replaces or removes files it uninstalls the service
(`service-hooks.nsh`), and refuses with attempts in flight.

The installer puts the window into `%LOCALAPPDATA%\Programs\ghorc-app`; Start menu and toasts name it
`ghorc` (`productName`), the exe stays `ghorc-app.exe` (`ghorc.exe` is the CLI). An uninstall removes
the files, the shortcut, the autostart entry and the WebView2 profile; an update keeps the last two.
