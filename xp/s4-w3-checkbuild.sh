#!/usr/bin/env bash
# Run through heavy.sh: a release build of the window under its own identifier (own single instance
# and WebView2 profile) for the live checks of W3.
set -o pipefail
cd "$(dirname "$0")/../rust"
export TAURI_CONFIG='{"identifier":"dev.ghorc.app.w3check"}'
cargo build -p ghorc-app --release 2>&1 | grep -vE '^\s*(Compiling|Downloaded)' | tail -15
