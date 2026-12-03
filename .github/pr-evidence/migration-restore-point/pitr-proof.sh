#!/bin/zsh
# Repeatable proof: restoring to the migration restore point undoes the batch.
# Usage, from the repository root (needs Homebrew postgresql@17):
# .github/pr-evidence/migration-restore-point/pitr-proof.sh "$PWD" /path/to/empty-work-dir
set -euo pipefail
export LC_ALL=en_US.UTF-8
WT=$1; W=$2; PG=/opt/homebrew/opt/postgresql@17/bin
rm -rf $W; mkdir -p $W/archive
free_port() { python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])'; }
P1=$(free_port); P2=$(free_port)
$PG/initdb -D $W/primary -U postgres -A trust >/dev/null
cat >> $W/primary/postgresql.conf <<EOF
wal_level = replica
archive_mode = on
archive_command = 'cp %p $W/archive/%f'
EOF
$PG/pg_ctl -D $W/primary -o "-p $P1 -k '' -c listen_addresses=127.0.0.1" -l $W/primary.log start >/dev/null
trap '$PG/pg_ctl -D $W/primary -m fast stop >/dev/null 2>&1 || true; $PG/pg_ctl -D $W/restored -m fast stop >/dev/null 2>&1 || true' EXIT
sleep 1
q() { $PG/psql -h 127.0.0.1 -p $1 -U postgres -d lux_test_pitr -tAqc "$2"; }
$PG/psql -h 127.0.0.1 -p $P1 -U postgres -qc "CREATE DATABASE lux_test_pitr"
# The production state before a release: every migration except the newest.
last=$(ls $WT/migrations/*.sql | sort | tail -1)
for f in $(ls $WT/migrations/*.sql | sort); do
  [[ $f == $last ]] && break
  $PG/psql -h 127.0.0.1 -p $P1 -U postgres -d lux_test_pitr -qv ON_ERROR_STOP=1 -f $f >/dev/null
done
q $P1 "INSERT INTO lux_records(owner,kind,id,data) VALUES('customer','project',gen_random_uuid(),'{\"name\":\"Saved before release\"}')"
$PG/pg_basebackup -h 127.0.0.1 -p $P1 -U postgres -D $W/base -X stream >/dev/null
before_version=$(q $P1 "SELECT max(version) FROM lux_migrations")

# The release: the real migration command.
out=$(LUX_MIGRATION_DATABASE_URL="postgresql://postgres@127.0.0.1:$P1/lux_test_pitr" node --no-warnings $WT/scripts/migrate.ts 2>&1 | grep -v '"event"' || true)
lsn=$(print -r -- "$out" | sed -nE 's/.*log position ([0-9A-F]+\/[0-9A-F]+).*/\1/p')
after_version=$(q $P1 "SELECT max(version) FROM lux_migrations")
# Work after the release that the restore should also remove.
q $P1 "INSERT INTO lux_records(owner,kind,id,data) VALUES('customer','project',gen_random_uuid(),'{\"name\":\"Saved after release\"}')"
q $P1 "SELECT pg_switch_wal()" >/dev/null
sleep 2

# Point-in-time recovery of a copy to the reported log position.
cp -R $W/base $W/restored
cat >> $W/restored/postgresql.conf <<EOF
restore_command = 'cp $W/archive/%f %p'
recovery_target_lsn = '$lsn'
recovery_target_action = 'promote'
archive_mode = off
EOF
touch $W/restored/recovery.signal
$PG/pg_ctl -D $W/restored -o "-p $P2 -k '' -c listen_addresses=127.0.0.1" -l $W/restored.log -w start >/dev/null
for i in {1..30}; do [[ $(q $P2 "SELECT pg_is_in_recovery()") == f ]] && break; sleep 1; done
restored_version=$(q $P2 "SELECT max(version) FROM lux_migrations")
restored_newest_table=$(q $P2 "SELECT to_regclass('lux_jira_connections') IS NOT NULL")
restored_projects=$(q $P2 "SELECT string_agg(data->>'name', ', ' ORDER BY sequence) FROM lux_records WHERE kind='project'")
cat <<EOF
{
  "postgres": "17 with log archiving (local, disposable)",
  "migrateOutput": $(print -r -- "$out" | python3 -c 'import json,sys;print(json.dumps(sys.stdin.read().strip()))'),
  "schemaVersionBeforeRelease": $before_version,
  "schemaVersionAfterRelease": $after_version,
  "restoredTo": "$lsn",
  "restoredSchemaVersion": $restored_version,
  "restoredHasTableFromNewestMigration": $([[ $restored_newest_table == t ]] && echo true || echo false),
  "restoredProjects": "$restored_projects"
}
EOF
