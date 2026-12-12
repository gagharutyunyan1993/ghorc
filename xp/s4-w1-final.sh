#!/usr/bin/env bash
# Run through heavy.sh: every check before the commit, then both shipped builds.
set -o pipefail
here="$(cd "$(dirname "$0")" && pwd)"
cd "$here/../rust"
quiet() { grep -vE '^\s*(Compiling|Downloaded|Checking|Blocking)'; }
cargo fmt --check && echo "fmt ok" || exit 1
cargo clippy --workspace --all-targets -- -D warnings 2>&1 | quiet | tail -8 || exit 1
cargo clippy -p ghorc-app --all-targets --features measure -- -D warnings 2>&1 | quiet | tail -4 || exit 1
cargo test --workspace > "$here/../rust/target/s4-w1-test.log" 2>&1; rc=$?
echo "cargo test rc=$rc"
awk '/^test result/ {p+=$4; f+=$6; i+=$8} END {print "passed", p, "failed", f, "ignored", i}' "$here/../rust/target/s4-w1-test.log"
[ $rc -eq 0 ] || exit 1
bash "$here/s4-w1-release.sh"
