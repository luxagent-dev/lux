# Hosted deployment

Lux uses Next.js on Vercel, Clerk sign-in, PostgreSQL on Neon, and private S3 evidence. Runs default to provider-hosted sandboxes (`openai_hosted`). `.env.example` lists every setting with setup notes.

## Service setup

1. Import the repository root into Vercel as a Next.js project. Use Node.js 24, Bun 1.5.0 for installation, and `bun run build`. Set `APP_ORIGIN` to the stable production HTTPS origin, without a trailing slash. Use separate databases and credentials for previews.
2. Create a Clerk production instance for your domain and enable email sign-in. Set `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` before the build, and set `CLERK_SECRET_KEY` server-side. Send Clerk `user.deleted` events to `/api/clerk-webhook` and set `CLERK_WEBHOOK_SIGNING_SECRET`. Set a separate random `LUX_CSRF_SECRET`. Account ownership uses the stable Clerk user ID.
3. Create a Neon database near the Vercel functions region. Set its TLS-enabled pooled URL as `DATABASE_URL`. Use a dedicated role with no access to other applications. With that URL in your local `.env`, run `bun run migrate`. Migration is explicit; builds and requests do not change schemas. Back up existing data before later migrations.
4. Review and deploy `infra/s3.yaml`. It creates a private encrypted bucket, rejects non-TLS access, expires evidence after 30 days, and retains the bucket on stack deletion. Replace the bucket placeholder in `infra/s3-access-policy.json` and grant that policy to Vercel's AWS identity. Set `AWS_REGION`, `S3_BUCKET`, and the identity's credentials in Vercel. The AWS SDK also supports its standard temporary credential chain.
5. For Discord, create a Discord application with a bot. Set `DISCORD_APPLICATION_ID`, `DISCORD_PUBLIC_KEY`, `DISCORD_BOT_TOKEN`, and `DISCORD_CLIENT_SECRET` in Vercel. Add `/api/integrations/notifications/discord/callback` on `APP_ORIGIN` as the OAuth redirect. After the release that serves `/api/integrations/discord/interactions` is live, run `bun run discord:setup` once with those values and `APP_ORIGIN` set. It points Discord at that endpoint and registers `/lux` in every server. Discord needs no always-on service.

## Keys and limits

Users save their own OpenAI, Anthropic, or Google keys in account settings, and runs bill those accounts. Set `OPENAI_API_KEY` on the control server only for the legacy prepaid mode. Set `LUX_ENCRYPTION_KEY` to 32 random bytes encoded as base64. Keep a secure backup: losing it makes saved target credentials unreadable. Do not replace it without a data re-encryption plan.

Set a separate random `CRON_SECRET`. Vercel calls `/api/cron` once per minute to process schedules, start work, and reconcile ended or expired runs. Monitor cron failures. Cron also confirms provider cancellation and delivers Discord run threads.

| Limit                            |              Default |
| -------------------------------- | -------------------: |
| Global live allocations          |                   10 |
| Global reserved minutes/month    |               10,000 |
| Concurrent allocations/account   |                    2 |
| Reserved minutes/account/month   |                  300 |
| Total model session attempts/run | Maximum findings + 1 |

Set `LUX_MAX_MACHINES` and `LUX_MONTHLY_MINUTES` to approved values. Operators manage account limits in `lux_limits`; users cannot change them through the API. Admission reserves the full time limit plus 10 minutes for cleanup. Early stops and failed starts do not refund it. Pausing does not extend the run's hard expiry. These are execution limits, not dollar-denominated model billing limits. Set a provider project budget and monitor token use separately.

Configure credential variable names on each project or MCP connection. Use **Credentials** to save or replace values. Values use account/project/name-bound authenticated encryption and are never returned by the dashboard API.

## Trust and recovery

- Vercel holds the database, OpenAI, S3, encryption, and Discord credentials. A run obtains only that project's target credentials. Never put platform credentials in a provider sandbox or a local worker.
- Workers cannot read another account or run, select another model, or attach an unrelated OpenAI session.
- Creation attempts are durable. An uncertain session creation is reconciled by run and attempt metadata, never blindly repeated.
- Provider cancellation is confirmed before cleanup is reported. Uncertain cleanup remains pending.
- Browser identities, cookies, and generated passwords stay in worker memory. A lost worker does not trigger automatic replay. Cleanup that needs lost authentication remains unresolved. After the run ends, a user can close a blocked run after manual review; this does not certify cleanup.
- S3 stores immutable JSON evidence bodies. PostgreSQL stores metadata and SHA-256 hashes. Reads check ownership and content integrity. Downloads require a user session. Findings remain after evidence expires.
- To investigate repositories, the server must reach `github.com` and `raw.githubusercontent.com` over HTTPS. It needs no GitHub token for public repositories. The dashboard offers **Connect GitHub** only when the server has a GitHub App. Without one, people enter a repository's address.
- Hosted targets cannot use private or metadata network addresses. Enter only targets that you are authorized to test.

## Agent outcomes

Apply migration 100 before upgrading the server. The existing cron refreshes public fixes through `api.github.com` over HTTPS. Subscribe the existing GitHub App to `pull_request` and `pull_request_review` for earlier checks. Signed deliveries wake known pulls. Public repositories without an installation use the same anonymous reads on a schedule.

Use the internal database views only within an authorized workspace. Always filter by `owner`. There is no customer endpoint or external analytics feed.

- `lux_outcome_runs` includes failed runs and runs without a pull request. It reads the available model and worker estimates in millionths of a US dollar. Missing values stay null. The control build identifies the server that created the run. Earlier runs have no recorded build.
- `lux_outcome_findings` links findings to discovery runs. `lux_outcome_publications` links each published revision to its repair run and original finding. Tracking starts when Lux saves a publication or recovers one after a timeout. Earlier results remain on their runs.
- `lux_outcome_current` separates discovery credit, fix credit and context. Native fixes start with unknown context. `lux_outcome_decisions` stores event and review IDs, times, revisions and evidence references. A rejection applies only to its exact closure. A revert requires explicit evidence dated at or after a merge. Unexplained closures keep an unknown reason.
- Run and finding views follow their source records. The evidence sweep removes publication links when either run expires. Deleting a run or finding removes its links. The last link removes the pull and its history. Account deletion clears the workspace's tracked pulls.

### Import a public catalog

Keep the file outside the checkout. Use only reviewed public GitHub links. Dry runs validate the file and count entries offline. For a write, set `LUX_OUTCOME_DATABASE_URL` in the importing process to the intended migrated database. The importer prints counts only.

```sh
node scripts/import-outcomes.ts "$CATALOG" --dry-run
node scripts/import-outcomes.ts "$CATALOG" --apply
```

An identical import adds nothing. A conflicting entry rolls back the batch. Catalog records live under `__public_catalog__` until an operator removes them. External IDs never create workspace links.

### Capacity and retries

The dispatcher spends up to five seconds and four requests per tick, with a shared budget of 48 requests per hour. It checks open pulls every 12 hours, closed pulls weekly and merged pulls every 30 days. Each check normally reads a pull and one timeline page with ETags. Extra pages resume from a saved cursor. Failures retry after five minutes with exponential backoff up to one day. GitHub rate limits pause the whole queue. Check the oldest `due_at`, `attempts` and `checked_at` in `lux_outcome_pulls` for delays. The schedule stretches under load.

With 100 open pulls, 350 closed and 300 merged, one timeline page each and no retries or notifications, expect about 520 requests per day. A local PostgreSQL 17 sample with 10,000 synthetic pulls and 100,000 commit events used about 37 MiB including indexes. This excludes publication links, existing run data, database churn, backups and compute. There are no model calls or extra services.

## Repository checks

Start with the [contributor checks](CONTRIBUTING.md#setup). Use these commands to check the hosted build and worker image.

```sh
bun run build
bun run build:local
LUX_TEST_DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:5432/lux_test_hosted bun run test:hosted-browser
podman build -f Dockerfile.worker -t lux-worker:test .
```

Use a disposable database whose name starts with `lux_test_`. Hosted tests use real PostgreSQL and the real S3 SDK against a local S3-compatible server. Model provider and Discord responses are simulated. Browser checks use the production build and test-signed sessions; they do not prove external Clerk sign-in. CI includes database, browser, and worker-image checks.

## Live acceptance after resource approval

1. Sign in through GitHub with two accounts. Verify isolation for records, controls, and exports.
2. Use an authorized disposable target with one known defect and one correct endpoint. Register cleanup before account creation.
3. Start a scoped run. Verify the model, provider, and limits. Verify overlapping runs are rejected.
4. Confirm the defect with a separate verification context and no false finding on the correct endpoint.
5. Pause, resume, guide, and stop. Verify target-resource cleanup and provider cancellation.
6. Check private S3 storage, hashes, authenticated downloads, and denial without a session.
7. Check worker failure, uncertain creation, hard expiry, and provider cancellation failure. None may cause duplicate writes or false cleanup claims.
8. Confirm cron operation and inspect actual costs before raising limits.

Do not call the hosted system live-verified until these checks pass. Repository tests cannot prove real cloud permissions, quotas, OAuth configuration, or billing behavior.
