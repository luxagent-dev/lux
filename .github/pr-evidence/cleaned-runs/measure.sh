#!/bin/zsh
# Repeatable proof: buffers one steady-state cron tick reads from lux_records.
# Usage, from any directory (needs Homebrew postgresql@17 and bun install):
#   .github/pr-evidence/cleaned-runs/measure.sh <repository checkout> <empty work dir>
# Applies the checkout's migrations to a disposable PostgreSQL 17, loads
# seed.sql, ticks until no more runs are marked cleaned, then measures one
# cron tick with that checkout's code, and prints JSON.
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
$PG/psql "$URL" -qv ON_ERROR_STOP=1 -f $HERE/seed.sql
[[ $HERE == $WT/.github/pr-evidence/cleaned-runs ]] || { mkdir -p $WT/.github/pr-evidence/cleaned-runs; cp $HERE/tick.ts $WT/.github/pr-evidence/cleaned-runs/; }
cd $WT
DATABASE_URL=$URL LUX_ENCRYPTION_KEY=$(openssl rand -base64 32) \
  AWS_REGION=us-east-1 AWS_ACCESS_KEY_ID=local AWS_SECRET_ACCESS_KEY=local S3_BUCKET=lux-measure \
  AWS_ENDPOINT_URL_S3=http://127.0.0.1:9 \
  node --no-warnings .github/pr-evidence/cleaned-runs/tick.ts 2>/dev/null | grep -v '^{"_time"' > $W/tick.json
jq --argjson rows "$($PG/psql "$URL" -tAc "SELECT json_object_agg(kind,n) FROM (SELECT kind,count(*) n FROM lux_records GROUP BY kind) k")" \
  --argjson megabytes "$($PG/psql "$URL" -tAc "SELECT round(pg_total_relation_size('lux_records')/1048576.0,1)")" \
  '. + {tableRows: $rows, tableMegabytes: $megabytes}' $W/tick.json
