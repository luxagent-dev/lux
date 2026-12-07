#!/bin/zsh
# Repeatable proof: buffers one steady-state cron tick reads, with a few runs
# still in stop cleanup. Usage (needs Homebrew postgresql@17 and bun install):
#   .github/pr-evidence/stop-cleanup-index/measure.sh <checkout> <empty work dir>
# Loads ../cleaned-runs/seed.sql, then this folder's seed.sql, and runs
# ../cleaned-runs/tick.ts with the checkout's code. Prints JSON.
set -euo pipefail
export LC_ALL=en_US.UTF-8
WT=${1:A}; W=${2:A}; PG=/opt/homebrew/opt/postgresql@17/bin; HERE=${0:A:h}
rm -rf $W; mkdir -p $W
P=$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')
$PG/initdb -D $W/db -U postgres -A trust >/dev/null
$PG/pg_ctl -D $W/db -o "-p $P -k '' -c listen_addresses=127.0.0.1 -c shared_preload_libraries=pg_stat_statements -c shared_buffers=256MB" -l $W/db.log -w start >/dev/null
trap '$PG/pg_ctl -D $W/db -m fast stop >/dev/null 2>&1 || true' EXIT
URL="postgresql://postgres@127.0.0.1:$P/lux_test_cron"
$PG/psql -h 127.0.0.1 -p $P -U postgres -qc "CREATE DATABASE lux_test_cron"
$PG/psql "$URL" -qc "CREATE EXTENSION pg_stat_statements"
LUX_MIGRATION_DATABASE_URL=$URL node --no-warnings $WT/scripts/migrate.ts >/dev/null
$PG/psql "$URL" -qv ON_ERROR_STOP=1 -f $HERE/../cleaned-runs/seed.sql
$PG/psql "$URL" -qv ON_ERROR_STOP=1 -f $HERE/seed.sql
cd $WT
DATABASE_URL=$URL LUX_ENCRYPTION_KEY=$(openssl rand -base64 32) \
  AWS_REGION=us-east-1 AWS_ACCESS_KEY_ID=local AWS_SECRET_ACCESS_KEY=local S3_BUCKET=lux-measure \
  AWS_ENDPOINT_URL_S3=http://127.0.0.1:9 \
  node --no-warnings .github/pr-evidence/cleaned-runs/tick.ts 2>/dev/null | grep -v '^{"_time"' > $W/tick.json
jq --argjson jobs "$($PG/psql "$URL" -tAc "SELECT count(*) FROM lux_jobs")" '. + {jobs: $jobs}' $W/tick.json
