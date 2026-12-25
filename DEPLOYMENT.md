# Hosted deployment

Lux uses Next.js on Vercel, Clerk sign-in, PostgreSQL on Neon, and private S3 evidence. Runs default to provider-hosted sandboxes (`openai_hosted`). `.env.example` lists every setting with setup notes.

## Service setup

1. Import the repository root into Vercel as a Next.js project. Use Node.js 24, Bun 1.4.5 for installation, and `bun run build`. Set `APP_ORIGIN` to the stable production HTTPS origin, without a trailing slash. Use separate databases and credentials for previews.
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
- Hosted targets cannot use private or metadata network addresses. Enter only targets that you are authorized to test.

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:b931e8426e1e9954e37d53bdfb1d92fe7c292d61b4b803a0dc724f6a0d871c0e -->

## Mac mini maintenance runner

Before enabling database backups or dispatching credential sealing, have a GitHub organization administrator create the `lux-maintenance` runner group. Allow only `luxagent-dev/lux` (a public repository) and restrict the group to these two workflow refs:

- `luxagent-dev/lux/.github/workflows/database-backup.yml@refs/heads/main`
- `luxagent-dev/lux/.github/workflows/queue-secrets.yml@refs/heads/main`

Keep `main` protected. Run `python3 scripts/ci-mini-setup.py` on the Mac mini with organization runner administration access as well as the existing repository and Lima access. Setup checks the group policy before registering the dedicated runner. Both jobs now run from `main` on that group; `LUX_CI_RUNNER` no longer selects their worker. The backup restore server uses a private Unix socket inside the maintenance runner's temporary directory and publishes no TCP port.

If the previous shared runners processed PR code and maintenance jobs, pause maintenance until you have checked the host and rebuilt any suspect runner state. Remove old backup containers and temporary dumps, and rotate previously exposed backup and release credentials before resuming. After setup, verify that both maintenance workflows select `lux-mini-maintenance` and that PR feedback still runs on its usual workers.

<!-- /coderabbit-ai-generated:v1 -->

## Repository checks

```sh
bun run check
LUX_TEST_DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:5432/lux_test_hosted bun run test
bun run build
bun run build:local
bun run test:browser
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
