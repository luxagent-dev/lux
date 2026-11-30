# Hosted deployment

Lux uses Next.js on Vercel, Clerk sign-in, PostgreSQL on Neon, and private S3 evidence. Runs default to provider-hosted sandboxes (`openai_hosted`). The Fly worker settings below apply only to the legacy worker path. `.env.example` lists every setting with setup notes.

## Service setup

1. Import the repository root into Vercel as a Next.js project. Use Node.js 24, Bun 1.4.5 for installation, and `bun run build`. Set `APP_ORIGIN` to the stable production HTTPS origin, without a trailing slash. Use separate databases and credentials for previews.
2. Create a Clerk production instance for your domain and enable email sign-in. Set `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` before the build, and set `CLERK_SECRET_KEY` server-side. Send Clerk `user.deleted` events to `/api/clerk-webhook` and set `CLERK_WEBHOOK_SIGNING_SECRET`. Set a separate random `LUX_CSRF_SECRET`. Account ownership uses the stable Clerk user ID.
3. Create a Neon database near the worker region. Set its TLS-enabled pooled URL as `DATABASE_URL`. Use a dedicated role with no access to other applications. With that URL in your local `.env`, run `bun run migrate`. Migration is explicit; builds and requests do not change schemas. Back up existing data before later migrations.
4. Review and deploy `infra/s3.yaml`. It creates a private encrypted bucket, rejects non-TLS access, expires evidence after 30 days, and retains the bucket on stack deletion. Replace the bucket placeholder in `infra/s3-access-policy.json` and grant that policy to Vercel's AWS identity. Set `AWS_REGION`, `S3_BUCKET`, and the identity's credentials in Vercel. The AWS SDK also supports its standard temporary credential chain.
5. Create a dedicated Fly worker app. Put no unrelated services or app secrets in it. Use a separate organization or private network from unrelated services. Authenticate Docker to Fly, then build and push:

```sh
docker buildx build --platform linux/amd64 -f Dockerfile.worker -t registry.fly.io/YOUR_WORKER_APP:release --push .
```

Resolve the pushed digest. Set `FLY_APP`, `FLY_REGION` (default `iad`), an app-scoped `FLY_API_TOKEN`, and `FLY_IMAGE=registry.fly.io/YOUR_WORKER_APP@sha256:EXACT_DIGEST` in Vercel. Lux rejects a mutable image tag. Do not use `fly deploy` to create an always-on service. Lux creates workers through the Machines API. The image includes Node.js 24 and Chromium, runs as a non-root user, and exposes no service ports.

## Keys and limits

Users save their own OpenAI, Anthropic, or Google keys in account settings, and runs bill those accounts. Set `OPENAI_API_KEY` on the control server only for the legacy prepaid mode. Set `LUX_ENCRYPTION_KEY` to 32 random bytes encoded as base64. Keep a secure backup: losing it makes saved target credentials unreadable. Do not replace it without a data re-encryption plan.

Set a separate random `CRON_SECRET`. Vercel calls `/api/cron` once per minute to process schedules, start work, and reconcile ended or expired Machines. Monitor cron failures. A worker has a hard exit timer, but cron must still remove stopped Machines and confirm remote cancellation.

| Limit                            |              Default |
| -------------------------------- | -------------------: |
| Global live allocations          |                   10 |
| Global reserved minutes/month    |               10,000 |
| Concurrent allocations/account   |                    2 |
| Reserved minutes/account/month   |                  300 |
| Total model session attempts/run | Maximum findings + 1 |

Set `LUX_MAX_MACHINES` and `LUX_MONTHLY_MINUTES` to approved values. Operators manage account limits in `lux_limits`; users cannot change them through the API. Admission reserves the full time limit plus 10 minutes for cleanup. Early stops and failed starts do not refund it. Pausing does not extend the Machine's hard expiry. These are execution limits, not dollar-denominated model billing limits. Set a provider project budget and monitor token use separately.

Configure credential variable names on each project or MCP connection. Use **Credentials** to save or replace values. Values use account/project/name-bound authenticated encryption and are never returned by the dashboard API.

## Trust and recovery

- Vercel holds the database, OpenAI, S3, encryption, and Fly control credentials. A Fly worker gets only a run ID, run-scoped token, control URL, and hard expiry. It obtains only that project's target credentials. Never put platform credentials in the worker app.
- Workers cannot read another account or run, select another model, or attach an unrelated OpenAI session.
- Creation attempts are durable. An uncertain Fly creation is reconciled by run and attempt metadata, never blindly repeated.
- Machine absence and model cancellation are checked separately. Provider failure does not prevent Machine removal. Uncertain cleanup remains pending.
- Browser identities, cookies, and generated passwords stay in worker memory. A lost worker does not trigger automatic replay. Cleanup that needs lost authentication remains unresolved. After Machine removal, a user can close a blocked run after manual review; this does not certify cleanup.
- S3 stores immutable JSON evidence bodies. PostgreSQL stores metadata and SHA-256 hashes. Reads check ownership and content integrity. Downloads require a user session. Findings remain after evidence expires.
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

Use a disposable database whose name starts with `lux_test_`. Hosted tests use real PostgreSQL and the real S3 SDK against a local S3-compatible server. Fly and OpenAI responses are simulated. Browser checks use the production build and test-signed sessions; they do not prove external Clerk sign-in. CI includes database, browser, and worker-image checks.

## Live acceptance after resource approval

1. Sign in through GitHub with two accounts. Verify isolation for records, controls, and exports.
2. Use an authorized disposable target with one known defect and one correct endpoint. Register cleanup before account creation.
3. Start a scoped run. Verify the exact image digest, Fly metadata, and resource size. Verify overlapping runs are rejected.
4. Confirm the defect with a separate verification context and no false finding on the correct endpoint.
5. Pause, resume, guide, and stop. Verify target-resource cleanup and Fly Machine absence.
6. Check private S3 storage, hashes, authenticated downloads, and denial without a session.
7. Check worker failure, uncertain creation, hard expiry, and provider cancellation failure. None may cause duplicate writes or false cleanup claims.
8. Confirm cron operation and inspect actual costs before raising limits.

Do not call the hosted system live-verified until these checks pass. Repository tests cannot prove real cloud permissions, quotas, OAuth configuration, or billing behavior.
