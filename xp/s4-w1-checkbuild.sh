#!/usr/bin/env bash
# Run through heavy.sh: a build for the short manual checks. Its own identifier, so that it runs beside a
# measurement, and the `measure` feature, so that it ends itself after GHORC_MEASURE_SECS.
set -o pipefail
cd "$(dirname "$0")/../rust"
export TAURI_CONFIG='{"identifier":"dev.ghorc.app.check"}'
cargo build -p ghorc-app --release --features measure 2>&1 | grep -vE '^\s*(Compiling|Downloaded)' | tail -5
