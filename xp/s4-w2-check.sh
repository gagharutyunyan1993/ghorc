#!/usr/bin/env bash
# Run through heavy.sh: format, then lints and tests of the window crate.
set -o pipefail
cd "$(dirname "$0")/../rust"
quiet() { grep -vE '^\s*(Compiling|Downloaded|Checking|Blocking|Locking|Adding)'; }
cargo fmt
cargo clippy -p ghorc-app --all-targets -- -D warnings 2>&1 | quiet | tail -40 || exit 1
cargo test -p ghorc-app -- --nocapture 2>&1 | quiet | grep -E "^(error|warning)|test |test result|FAILED|panicked|silent service|-->" | head -60
