#!/bin/zsh
# Repeatable proof: what one run-page change check reads from PostgreSQL.
# Usage, from any directory (needs Homebrew postgresql@17 and bun install):
#   .github/pr-evidence/run-revision-reads/measure.sh <repository checkout> <empty work dir>
# Applies the checkout's migrations to a disposable PostgreSQL 17, seeds one
# run, calls the run's revision endpoint with that checkout's code, and prints JSON.
set -euo pipefail
export LC_ALL=en_US.UTF-8
WT=${1:A}; W=${2:A}; PG=/opt/homebrew/opt/postgresql@17/bin; HERE=${0:A:h}
rm -rf $W; mkdir -p $W
P=$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')
$PG/initdb -D $W/db -U postgres -A trust >/dev/null
$PG/pg_ctl -D $W/db -o "-p $P -k '' -c listen_addresses=127.0.0.1 -c shared_preload_libraries=pg_stat_statements" -l $W/db.log -w start >/dev/null
trap '$PG/pg_ctl -D $W/db -m fast stop >/dev/null 2>&1 || true' EXIT
URL="postgresql://postgres@127.0.0.1:$P/lux_test_revision"
$PG/psql -h 127.0.0.1 -p $P -U postgres -qc "CREATE DATABASE lux_test_revision"
$PG/psql -h 127.0.0.1 -p $P -U postgres -d lux_test_revision -qc "CREATE EXTENSION pg_stat_statements"
LUX_MIGRATION_DATABASE_URL=$URL node --no-warnings $WT/scripts/migrate.ts >/dev/null
[[ $HERE == $WT/.github/pr-evidence/run-revision-reads ]] || { mkdir -p $WT/.github/pr-evidence/run-revision-reads; cp $HERE/checks.ts $WT/.github/pr-evidence/run-revision-reads/; }
cd $WT
DATABASE_URL=$URL LUX_ENCRYPTION_KEY=$(openssl rand -base64 32) LUX_CSRF_SECRET=measure LUX_RUNTIME=local \
  node --no-warnings .github/pr-evidence/run-revision-reads/checks.ts 2>/dev/null | grep -v '^{"_time"'
