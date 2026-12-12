#!/usr/bin/env bash
# Run through heavy.sh: every check before the commit, then the shipped build.
set -o pipefail
here="$(cd "$(dirname "$0")" && pwd)"
cd "$here/../rust"
quiet() { grep -vE '^\s*(Compiling|Downloaded|Checking|Blocking)'; }
cargo fmt --check && echo "fmt ok" || exit 1
cargo clippy --workspace --all-targets -- -D warnings 2>&1 | quiet | tail -8 || exit 1
cargo test --workspace > target/s4-w2-test.log 2>&1; rc=$?
echo "cargo test rc=$rc"
awk '/^test result/ {p+=$4; f+=$6; i+=$8} END {print "passed", p, "failed", f, "ignored", i}' target/s4-w2-test.log
[ $rc -eq 0 ] || { grep -E "^error|FAILED|panicked" target/s4-w2-test.log | head -20; exit 1; }
cargo tree -e features -i serde_json -p ghorc > target/s4-w2-features.txt
diff <(tr -d '\r' < ../xp/s4-w1-features-before.txt | sed 's/([^)]*)//g') <(sed 's/([^)]*)//g' target/s4-w2-features.txt) && echo "serde_json features equal"
echo "tauri in ghorc tree: $(cargo tree -p ghorc | grep -c tauri)"
cargo build -p ghorc-app --release 2>&1 | quiet | tail -3
