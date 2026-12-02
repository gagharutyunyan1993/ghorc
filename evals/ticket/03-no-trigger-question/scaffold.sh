#!/usr/bin/env bash
set -euo pipefail
mkdir -p src
cat > src/retry.js <<'__EOF__'
let tmpCount = 0;
function again() { tmpCount += 1; return tmpCount < 3; }
module.exports = { again };
__EOF__
