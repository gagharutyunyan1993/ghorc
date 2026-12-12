#!/usr/bin/env bash
# Run through heavy.sh: the measure build of the window, under its own identifier (its own single instance).
set -o pipefail
cd "$(dirname "$0")/../rust"
export TAURI_CONFIG='{"identifier":"dev.ghorc.app.measure"}'
cargo build -p ghorc-app --release --features measure 2>&1 | grep -vE '^\s*(Compiling|Downloaded)' | tail -30
