# Hosted deployment

Lux uses Next.js on Vercel, Clerk sign-in, PostgreSQL on Neon, and private S3 evidence. Runs default to provider-hosted sandboxes (`openai_hosted`). `.env.example` lists every setting with setup notes.

## Service setup

1. Import the repository root into Vercel as a Next.js project. Use Node.js 24, Bun 1.5.0 for installation, and `bun run build`. Set `APP_ORIGIN` to the stable production HTTPS origin, without a trailing slash. Use separate databases and credentials for previews.
2. Create a Clerk production instance for your domain and enable email sign-in. Set `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` before the build, and set `CLERK_SECRET_KEY` server-side. Send Clerk `user.deleted` events to `/api/clerk-webhook` and set `CLERK_WEBHOOK_SIGNING_SECRET`. Set a separate random `LUX_CSRF_SECRET`. Account ownership uses the stable Clerk user ID.
3. Create a Neon database near the Vercel functions region. Set its TLS-enabled pooled URL as `DATABASE_URL`. Use a dedicated role with no access to other applications. With that URL in your local `.env`, run `bun run migrate`. Migration is explicit; builds and requests do not change schemas. Back up existing data before later migrations.
4. Review and deploy `infra/s3.yaml`. It creates a private encrypted bucket, rejects non-TLS access, and retains the bucket on stack deletion. Lux deletes evidence after 30 days unless an account changes that. The bucket's own expiry, after 730 days, only catches what Lux misses. Replace the bucket placeholder in `infra/s3-access-policy.json` and grant that policy to Vercel's AWS identity. Set `AWS_REGION`, `S3_BUCKET`, and the identity's credentials in Vercel. The AWS SDK also supports its standard temporary credential chain.
5. For Discord, create a Discord application with a bot. Set `DISCORD_APPLICATION_ID`, `DISCORD_PUBLIC_KEY`, `DISCORD_BOT_TOKEN`, and `DISCORD_CLIENT_SECRET` in Vercel. Add `/api/integrations/notifications/discord/callback` on `APP_ORIGIN` as the OAuth redirect. After the release that serves `/api/integrations/discord/interactions` is live, run `bun run discord:setup` once with those values and `APP_ORIGIN` set. It points Discord at that endpoint and registers `/lux` in every server. Discord needs no always-on service.

## Keys and limits

To offer Lux credits, set `LUX_HOSTED_ANTHROPIC_API_KEY` on the control server, with the Stripe and Metronome settings in `.env.example`. Runs paid with credits use that key. Otherwise, users save their own OpenAI, Anthropic, or Google keys in account settings, and runs bill those accounts. Set `LUX_ENCRYPTION_KEY` to 32 random bytes encoded as base64. Keep a secure backup: losing it makes saved target credentials unreadable. Do not replace it without a data re-encryption plan.

Set a separate random `CRON_SECRET`. Vercel calls `/api/cron` once per minute to process schedules, start work, and reconcile ended or expired runs. Monitor cron failures. Cron also confirms provider cancellation and delivers Discord run threads.

| Limit                      | Default |
| -------------------------- | ------: |
| Hosted runs at once        |       5 |
| Spending a month           |  $1,000 |
| Lux credits spent a day    |     $50 |
| Runs at once, each account |       2 |
| Spending a month, account  |    $100 |

At most 5 hosted runs work at once. This limit is fixed. `LUX_MAX_MACHINES` only limits local Podman workers. `LUX_MONTHLY_CENTS` sets the monthly spending limit for the whole deployment, and `LUX_HOSTED_DAILY_LIMIT_CENTS` sets how much all runs paid with Lux credits can use in 24 hours. Operators raise an account's allowance with `scripts/account-allowance.ts` or the operator API. Users can set lower limits for themselves. A run holds its full cost limit when it starts, and is charged its recorded cost when it ends. Pausing does not extend the run's hard expiry. Provider usage can arrive late and pass these limits, so also set a budget with each provider.

Configure credential variable names on each project or MCP connection. Use **Credentials** to save or replace values. Values use account/project/name-bound authenticated encryption and are never returned by the dashboard API.

## Trust and recovery

- Vercel holds the database, model provider, S3, encryption, and Discord credentials. A run obtains only that project's target credentials. Never put platform credentials in a provider sandbox or a local worker.
- Workers cannot read another account or run, select another model, or attach an unrelated OpenAI session.
- Creation attempts are durable. An uncertain session creation is reconciled by run and attempt metadata, never blindly repeated.
- Provider cancellation is confirmed before cleanup is reported. Uncertain cleanup remains pending.
- Browser identities, cookies, and generated passwords stay in worker memory. A lost worker does not trigger automatic replay. Cleanup that needs lost authentication remains unresolved. After the run ends, a user can close a blocked run after manual review; this does not certify cleanup.
- S3 stores immutable JSON evidence bodies. PostgreSQL stores metadata and SHA-256 hashes. Reads check ownership and content integrity. Downloads require a user session. Findings remain after evidence expires.
- To investigate repositories, the server must reach `github.com` and `raw.githubusercontent.com` over HTTPS. It needs no GitHub token for public repositories. The dashboard offers **Connect GitHub** only when the server has a GitHub App. Without one, people enter a repository's address.
- Hosted targets cannot use private or metadata network addresses. Enter only targets that you are authorized to test.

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

1. Sign in with two accounts. Verify isolation for records, controls, and exports.
2. Use an authorized disposable target with one known defect and one correct endpoint. Register cleanup before account creation.
3. Start a scoped run. Verify the model, provider, and limits. Verify overlapping runs are rejected.
4. Confirm the defect with a separate verification context and no false finding on the correct endpoint.
5. Pause, resume, guide, and stop. Verify target-resource cleanup and provider cancellation.
6. Check private S3 storage, hashes, authenticated downloads, and denial without a session.
7. Check worker failure, uncertain creation, hard expiry, and provider cancellation failure. None may cause duplicate writes or false cleanup claims.
8. Confirm cron operation and inspect actual costs before raising limits.

Do not call the hosted system live-verified until these checks pass. Repository tests cannot prove real cloud permissions, quotas, OAuth configuration, or billing behavior.
