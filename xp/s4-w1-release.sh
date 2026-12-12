#!/usr/bin/env bash
# Run through heavy.sh: the shipped build (no `measure`), both ways of the plan, and the window tests.
set -o pipefail
cd "$(dirname "$0")/../rust"
quiet() { grep -vE '^\s*(Compiling|Downloaded|Checking|Blocking)'; }
cargo test -p ghorc-app 2>&1 | quiet | grep -E "^(error|warning)|test result|FAILED|panicked" || exit 1
cargo build -p ghorc-app --release 2>&1 | quiet | tail -5 || exit 1
cd ghorc-app && cargo tauri build --no-bundle 2>&1 | quiet | tail -12
