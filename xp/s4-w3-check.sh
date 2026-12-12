#!/usr/bin/env bash
# Run through heavy.sh: the checks before the commit.
set -o pipefail
cd "$(dirname "$0")/.."
quiet() { grep -vE "^\s*(Compiling|Downloaded|Checking|Blocking|Locking|Adding)"; }
(cd rust && cargo fmt --check) && echo fmt ok
(cd rust && cargo clippy --workspace --all-targets -- -D warnings 2>&1 | quiet | tail -5) && echo clippy ok
(cd rust && cargo test --workspace 2>&1 | grep -E "test result|FAILED|panicked" | awk "/test result/ {p+=\$4; f+=\$6; i+=\$8; next} {print} END {print \"cargo test: passed\", p, \"failed\", f, \"ignored\", i}")
node --test "rust/ghorc-app/ui/core/*.test.js" tests/model-guide.test.cjs tests/v03.test.cjs tests/ci-cyrillic-step.test.cjs 2>&1 | grep -E "^ℹ (tests|pass|fail)|✖"
git add -A && node scripts/check-public.cjs --ci | tail -3
node scripts/count-rust.cjs | tail -2
