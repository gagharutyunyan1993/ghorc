#!/usr/bin/env bash
set -euo pipefail
mkdir -p services/api services/worker web
echo "// api profile handler" > services/api/profile.js
echo "// export builder" > services/worker/export.js
echo "// profile form" > web/profile.js
mkdir -p migrations
echo "-- 001 init" > migrations/001_init.sql
