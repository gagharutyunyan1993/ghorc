#!/usr/bin/env bash
# Run through heavy.sh: format, lints, tests of the whole workspace, then the measure build.
set -o pipefail
here="$(cd "$(dirname "$0")" && pwd)"
cd "$here/../rust"
quiet() { grep -vE '^\s*(Compiling|Downloaded|Checking|Blocking)'; }
cargo fmt
cargo fmt --check && echo "fmt ok" || exit 1
cargo clippy --workspace --all-targets -- -D warnings 2>&1 | quiet | tail -30 || exit 1
cargo clippy -p ghorc-app --all-targets --features measure -- -D warnings 2>&1 | quiet | tail -30 || exit 1
cargo test --workspace 2>&1 | quiet | grep -E "^(error|warning)|test result|FAILED|panicked|Running" | tail -50 || exit 1
bash "$here/s4-w1-build.sh"
