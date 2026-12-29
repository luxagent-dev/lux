// Run content is erased in bounded batches. Usage, payment, and security audit
// facts remain; none of their retained columns contain prompts or evidence.
export const retainedRunTables = new Set([
  "lux_run_attribution",
  "lux_model_usage",
  "lux_reservations",
  "lux_prepaid_reservations",
  "lux_metronome_usage_events",
  "lux_funded_requests",
  "lux_deployment_events",
  "lux_run_data_deletions",
]);
export const runDataTables = [
  [
    "lux_customer_requests",
    "owner=$1 AND jsonb_path_exists(response,'$.** ? (@ == $run)',jsonb_build_object('run',$2::text))",
  ],
  [
    "lux_webhook_deliveries",
    "owner=$1 AND (finding_id=ANY($3::uuid[]) OR (event_type='finding.not_reproduced' AND event_payload->>'findingId'=ANY($3::uuid[]::text[])) OR jsonb_path_exists(event_payload,'$.** ? (@ == $run)',jsonb_build_object('run',$2::text)))",
  ],
  ...[
    "lux_finding_notifications",
    "lux_finding_activity",
    "lux_linear_links",
    "lux_linear_creations",
    "lux_jira_links",
  ].map((table) => [table, "owner=$1 AND finding_id=ANY($3::uuid[])"]),
  ...[
    "lux_discord_finding_threads",
    "lux_slack_run_threads",
    "lux_discord_run_threads",
    "lux_trace_secrets",
    "lux_calls",
    "lux_commands",
    "lux_provider_resources",
    "lux_evidence_sweeps",
    "lux_private_code",
    "lux_preview_checks",
    "lux_support_access",
    "lux_support_reads",
    "lux_sessions",
    "lux_jobs",
  ].map((table) => [table, "owner=$1 AND run_id=$2::uuid"]),
  ["lux_rpc", "run_id=$2::uuid"],
  ["lux_session_attempts", "run_id=$2::uuid"],
  // Google journal keys are captured before session rows are erased.
  ["lux_google_journal", "owner=$1 AND id=ANY($4::text[])"],
  ["lux_records", "owner=$1 AND data->>'runId'=$2::text"],
] as const;
