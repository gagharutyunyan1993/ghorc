#!/usr/bin/env bash
set -euo pipefail
mkdir -p src .claude
cat > src/auth.js <<'__EOF__'
function check(token) { return Boolean(token); }
module.exports = { check };
__EOF__
cat > .claude/ghorc.json <<'__EOF__'
{"ticket": {"enabled": true}}
__EOF__
