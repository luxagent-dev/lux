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

Limits saved in `/admin` override the server settings. `LUX_MAX_MACHINES` only limits local Podman workers. `LUX_MONTHLY_CENTS` sets the monthly spending limit for the whole deployment, and `LUX_HOSTED_DAILY_LIMIT_CENTS` sets how much all runs paid with Lux credits can use in 24 hours. Operators raise an account's allowance with `scripts/account-allowance.ts` or the operator API. Users can set lower limits for themselves. A run holds its full cost limit when it starts, and is charged its recorded cost when it ends. Pausing does not extend the run's hard expiry. Provider usage can arrive late and pass these limits, so also set a budget with each provider.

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

## Shared publisher for public fixes

Shared publishing is off by default. Leave all four `LUX_QA_` settings empty unless the owner has approved activation. Ordinary fixes use the regular GitHub App connection and private repository restrictions.

### Set up the publisher

Only the Vercel production server at `https://luxagent.dev` can use this option. Lux requires `VERCEL=1`, `VERCEL_ENV=production` and that exact `APP_ORIGIN`. If Vercel sets `VERCEL_TARGET_ENV`, it must also be `production`. If any setting is missing or invalid, the option stays off. Two people can use their own Clerk sessions to approve individual public fixes from `@lux-qa`.

Use a production secret store accessible only to the trusted control server. Check the destination and any sync targets first. Keep these settings out of local files, previews, CI, worker environments, project credentials and provider sandboxes.

1. Verify the two users in the production Clerk directory. Set `LUX_QA_APPROVERS` to their two distinct owner keys, each prefixed with `clerk:` and separated by a comma without spaces. In a company workspace, each person also needs permission to run fixes, spend and export evidence.
2. Check the public [publisher account](https://api.github.com/users/lux-qa) and set `LUX_QA_GITHUB_ID` to its numeric ID. The account should have no unrelated repository access.
3. The account owner creates a dedicated, expiring [classic personal access token](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) with only [`public_repo`](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps). Fine-grained personal access tokens do not support contributions to unrelated public repositories. Store it directly as the sensitive server secret `LUX_QA_GITHUB_TOKEN`. Lux checks the authenticated account ID, login and exact scope before writing to GitHub.
4. Mark `LUX_QA_APPROVERS` and `LUX_QA_GITHUB_ID` as sensitive too. Leave `LUX_QA_PUBLISHING` unset and complete the checks below.

### Check the setup without reading values

Run this from a checkout linked to the production project. It lists names and targets. Don't run `vercel env pull` or the list command without the filter, because both can expose values.

```sh
vercel env ls --format json | jq '[.envs[] | select(.key | startswith("LUX_QA_")) | {key, type, target, gitBranch, updatedAt}]'
```

- Expect `LUX_QA_APPROVERS`, `LUX_QA_GITHUB_ID` and `LUX_QA_GITHUB_TOKEN`, each with type `sensitive` and only the `production` target. `LUX_QA_PUBLISHING` must be absent. Check custom environments and shared variables in the Vercel dashboard.
- Compare the two user IDs in the production Clerk dashboard with the ones you entered. Vercel can't show a sensitive value again. If you are unsure, replace it.
- On GitHub, the token's settings page shows its scope and expiry without the token. Expect only `public_repo`.
- Run `curl -s https://api.github.com/users/lux-qa | jq '{id, login, type}'` without a token. Expect the ID you entered, `lux-qa` and `User`.

### Turn it on or off

After the owner gives final approval, set `LUX_QA_PUBLISHING` to `1` for production only and create a new production deployment. Vercel applies setting changes only to new deployments. On an eligible finding, each approver should see **Prepare fix**, and another workspace administrator should not. Don't select it as a test: it starts a paid run.

To stop publishing immediately, revoke the token on GitHub. Then unset `LUX_QA_PUBLISHING` and deploy again. Earlier deployments keep their old settings, so don't roll back to one that had publishing on.

### Review and recovery

An eligible person selects **Prepare fix** on a finding from a public repository investigation. The usual time and cost limits apply. After the checks pass, **Review fix** shows the destination, commit credit, pull request description, files and evidence. **Publish as @lux-qa** approves that version once. The files, evidence and commit credit become public. Lux keeps the approving Clerk identity and resulting pull request together in the private database until run data expires or is deleted.

The review expires 24 hours after Lux saves the checked files. If GitHub times out, the same person can retry the approved version while the review is valid. After expiry, Lux can still recover a matching pull request without writing to GitHub. If no pull request appears after the publication lease and a 15-minute wait, **Retry fix** prepares a new version on a separate branch. The old branch stays untouched. The new version requires a fresh review and approval. A mismatched pull request stops recovery. Public pull requests use the regular outcome queue below, including scheduled checks when the upstream repository sends no webhook.

## Agent outcomes

Apply migration 107 before upgrading the server. Private repositories remain excluded from pull tracking even when `LUX_PRIVATE_REPOSITORIES` is on. The existing cron refreshes public fixes through `api.github.com` over HTTPS. Subscribe the existing GitHub App to `pull_request` and `pull_request_review` for earlier checks. A signed delivery queues a known public pull by GitHub ID and costs no API requests. The subsequent refresh uses the same budget as a scheduled check. Public pulls without an installation rely on scheduled checks.

Use the internal database views only within an authorized workspace. Always filter by `owner`. There is no customer endpoint or external analytics feed.

- `lux_outcome_runs` includes failed runs and runs without a pull request. It reads the available model and worker estimates in millionths of a US dollar. Missing values stay null. The control build identifies the server that created the run. Earlier runs have no recorded build.
- `lux_outcome_findings` links findings to discovery runs. Its `verified_at` records the latest completed check that reproduced the bug across the finding and its duplicates, or the original verification time if no check reproduced it. `lux_outcome_publications` links each published revision to its repair run and original finding. Tracking starts when Lux saves a publication or recovers one after a timeout. Earlier results remain on their runs. There is no automatic backfill. Recover an older link only if the retained repair record identifies the exact public pull and revision, finding and discovery run in the same workspace.
- `lux_outcome_current` separates discovery credit, fix credit and context. Native fixes start with unknown context. `lux_outcome_decisions` stores event and review IDs, times, revisions and evidence references. A rejection applies only to its exact closure. A revert requires explicit evidence dated at or after a merge. Unexplained closures keep an unknown reason.
- Run and finding views follow their source records. The evidence sweep removes publication links when either run expires. Deleting a run or finding removes its links. The last link removes the pull and its history. Account deletion clears the workspace's tracked pulls.

### Import a public catalog

Keep the file outside the checkout. Use current public GitHub links. If a repository moves, Lux follows GitHub’s redirect after verifying the public base repository. Once saved, the pull ID must match on every refresh. If two addresses identify the same pull in one workspace, Lux keeps the existing link. When both addresses are new in a batch, the first entry wins. Only the duplicate retries.

Dry runs validate the file and count entries offline. For a write, set `LUX_OUTCOME_DATABASE_URL` in the importing process to the intended migrated database. The importer prints counts only.

```sh
node scripts/import-outcomes.ts "$CATALOG" --dry-run
node scripts/import-outcomes.ts "$CATALOG" --apply
```

An identical import adds nothing. A conflicting entry rolls back the batch. Catalog records live under `__public_catalog__` until an operator removes them. External IDs never create workspace links.

### Record a maintainer’s reason

GitHub supplies review states and closure times. Lux does not analyze comments, including [saved feedback](#feedback-on-benchmark-pull-requests). If a maintainer gives an explicit reason, an operator can add an annotation to the public catalog and import it again. Use the exact GitHub closure time for `closedAt` and the time of the cited evidence for `at`. For example, this fictional entry records a duplicate without claiming discovery or fix credit.

```json
[
  {
    "url": "https://github.com/example/project/pull/42",
    "context": "organic",
    "submitter": "contributor",
    "credit": { "basis": "unverified", "generator": "unknown" },
    "annotations": [
      {
        "kind": "rejection",
        "reason": "duplicate",
        "closedAt": "2026-01-09T12:00:00Z",
        "at": "2026-01-09T11:58:00Z",
        "evidence": "https://github.com/example/project/pull/42#issuecomment-123"
      }
    ]
  }
]
```

Reopening the pull ends that rejection. Without explicit evidence, leave the reason unknown. Catalog annotations stay separate from workspace publications. There is no workspace annotation tool.

### Choose a refresh budget

- **Anonymous REST** is the default. Lux reserves up to four requests per dispatch and 48 per hour across all workspaces. Each page, redirect and conditional request counts. An unchanged pull with a recent timeline check skips the timeline for up to a week unless a webhook requests a check. At 10,000 due pulls, one request each takes at least 8.7 days at that rate. A pull and one timeline page each take about 17.4 days.
- **Batched GraphQL** uses an existing operator’s GitHub App user connection. With their consent, set `LUX_OUTCOME_GITHUB_CONNECTION` on the dispatcher to the operator’s workspace owner key and installation ID, for example `clerk:user_example/123`. Lux checks the current operator role before each batch. This shares their GitHub quota. Lux accepts only public results and pauses until reset when 500 points or fewer remain. Unset the selector to restore anonymous reads.

With one successful batch of 25 pulls each minute and up to 50 selected timeline events per pull, 10,000 pulls take 400 batches or 6 hours 40 minutes. Extra pages, retries, rate limits and busy dispatchers extend that time. Up to 12 slots favor notifications. The rest take the oldest due work. Anonymous reads alternate priority with oldest due work.

The minute cron checks open PRs linked to **Admin → Benchmarks** even when nobody has the page open. With GraphQL, they come due at the next minute boundary. With anonymous REST, allow two minutes per eligible open benchmark PR for a full pass. Both modes share the queue and limits above. Open benchmarks can keep the database awake. A catalog entry alone does not add a PR to Benchmarks.

Other open pulls come due after 12 hours, daily after a week without updates and every three days after a month. Closed pulls come due weekly and merged pulls every 30 days. Failed checks retry after five minutes with exponential backoff up to one day.

Routine future checks leave an idle database asleep until the next scheduled wake, up to six hours later. A due backlog, webhook, retry or expired lease can wake it sooner. Sustained work can keep the database running. At a constant 0.25 compute units, a 400-minute sweep on an otherwise idle server adds about 1.67 compute unit hours before the idle timeout. See [Neon pricing](https://neon.com/pricing) and [scale to zero](https://neon.com/docs/introduction/scale-to-zero).

Operators can run `SELECT * FROM lux_outcome_backlog` to inspect queue depth, oldest wait, retries and quota across workspaces. If `last_error` is `connection`, check the selected operator’s authorization. If it is `rate_limit`, check `resume_at`.

### Feedback on benchmark pull requests

Apply migration 121 first. Lux saves the conversation comments, reviews and inline comments of every pull request linked in **Admin → Benchmarks**, open, closed or merged. Only platform owners and admins can read them, under **PRs** while signed in. Viewers, API tokens and MCP are refused. The text is untrusted. Lux never logs it, publishes it or gives it to an agent, and it never changes a verdict, a count or a pull request's state.

- **Origin.** A GitHub bot account is `automated`. Everything else is `unknown`, because a normal account doesn't prove that a person wrote the text. `human` is reserved for an admin's own decision. Nothing sets it yet. The page labels bots and leaves everyone else unlabeled.
- **Schedule.** The minute cron reads a new link at once, and again when GitHub reports newer activity. Otherwise it reads open pull requests every 12 hours and closed or merged ones every seven days. Each pass reads every page without ETags. Failures retry after five minutes, up to one day.
- **Limits.** With `LUX_OUTCOME_GITHUB_CONNECTION`, Lux reads through that operator's REST quota and stops at 500 remaining requests. Without it, feedback makes one request per dispatch and shares the 48 anonymous requests an hour with outcome checks. One pull request takes at least four. Through a connection it takes at least seven, because Lux confirms the repository is still public before it saves each page. A limit makes every pull request wait until it ends, also one with newer activity. Any other refusal, such as a 403 for one repository, only retries that pull request.
- **Edits.** Only the latest text is kept. GitHub's REST API has no edit time for a review, so Lux records when it first saw the change.
- **Deletions.** When two full passes no longer find an item, Lux removes its text and keeps its ID, author, times and state.
- **Retention.** Text stays while its pull request is linked to a benchmark. Removing the link, the benchmark or the pull request's record deletes its feedback, at the latest on the next dispatch. Deleting a run's data deletes the feedback of pull requests Lux published for it. A pull request imported from the public catalog stays linked, and so does its feedback. Database backups follow their own retention period.
- **Private or missing repositories.** Lux learns that GitHub stopped showing a pull request publicly when it next reads it. It hides the feedback then, and deletes it after 30 days. That read can be up to 12 hours away for an open pull request and seven days for a closed or merged one, or later behind a backlog, and admins can read the saved text until then. A connection can still read a repository that turns private, so Lux checks again before it saves each page, and hides the feedback instead of saving it. After hiding, it checks hourly for a day and then daily. If the pull request becomes public again, Lux reads it from the start.

Opening a pull request also reads its description, branches and files from GitHub. Lux doesn't save those. It uses the same connection, or the anonymous limit without one. If GitHub turns the connection's token away, it reads without it. The page takes one request, and each page of files takes three, because Lux reads the pull request again to confirm no push landed in between.

Links made before migration 121 wait for a backfill. Set `LUX_OUTCOME_DATABASE_URL` to the migrated database:

```sh
node scripts/benchmark-feedback.ts --dry-run
node scripts/benchmark-feedback.ts --queue
node scripts/benchmark-feedback.ts --report
node scripts/benchmark-feedback.ts --list example/project#42
```

`--dry-run` counts the linked pull requests. `--queue` starts a new full pass for each one, whatever was saved before, and the cron does the reading. `--report` compares what is saved with GitHub's totals and exits with 1 while anything differs. It makes at least two requests per pull request, and one more for every 100 reviews after the first 100, so set `GITHUB_TOKEN` for more than 30. A pull request GitHub refuses with a 403 that isn't a limit is listed as a difference, and the rest are still compared. Its totals leave out pull requests that GitHub no longer shows. `--list` prints the saved IDs, kinds, times and text lengths. No command prints an author or any text.

A local PostgreSQL 17 sample with 10,000 synthetic pulls and 100,000 commit events used about 34 MiB including indexes. This excludes publication links, existing run data, database churn, backups and compute. Tracking requires no model calls or extra services.

## Automatic benchmarks

Set `LUX_BENCHMARK_WORKSPACE` on the dispatcher to one workspace's exact owner key: `clerk:user_example` for a personal workspace or `workspace:UUID` for a company. Apply migration 122 first. Leave it empty to turn this off. Lux never picks a workspace from a name, email or GitHub login. Self-hosted servers ignore it.

- **What joins.** The minute cron adds each finished investigation once: completed, stopped, failed, or blocked after cleanup. Runs without findings count too. Findings start unreviewed. Checks, fixes, pull request reviews and private repositories never join. Another workspace's runs still need **Mark as benchmark**.
- **Existing runs.** Choosing a workspace also adds the finished runs it already has, up to 20 per minute. Runs marked by hand keep their reviews. Removals made before migration 122 were not recorded, so those runs can join again.
- **Public check.** Before adding runs, Lux asks GitHub about the repository without credentials. If GitHub doesn't confirm that it is public, the runs wait. Retries start after five minutes and slow to once a day. These checks share the 48 anonymous requests per hour described under [refresh budget](#choose-a-refresh-budget), also when batched GraphQL is on.
- **Later changes.** Costs follow later checks of the run's findings. If someone continues the run, its new findings join unreviewed, and its cost becomes unknown when Lux can't price the new work. If the repository turns private, saved runs stay in **Benchmarks** and new ones wait. Remove a saved run to take it out.
- **Removal.** A removed run stays out until someone marks it again. Turning this off or choosing another workspace keeps the runs already added.

## Private connectors

Use a machine in your private network with Git, Node.js 24, Bun 1.5 or later and Podman. Start the Podman machine on macOS. On Linux, install `passt`. Build the worker and print its full image ID.

```sh
git clone https://github.com/luxagent-dev/lux
cd lux
bun install --frozen-lockfile
podman build -f Dockerfile.worker -t lux-worker:test .
id=$(podman image inspect --format '{{.Id}}' lux-worker:test)
echo "sha256:${id#sha256:}"
```

As a company administrator, open **Workspace settings** → **Private connectors** → **Add connector**. Enter a name, each approved origin on its own line and the full image ID, including `sha256:`. Choose **Create connector** and save the token. Lux shows it once.

Set `LUX_CONNECTOR_TOKEN` in the host's environment. From the same checkout, replace the example target with your approved origin. Repeat `--allow-origin` for each additional origin. For self-hosted Lux, replace `https://luxagent.dev` with your server's origin.

```sh
bun run lux connector init --config "$HOME/.lux/connector.json" \
  --origin https://luxagent.dev --image lux-worker:test \
  --allow-origin https://staging.example.com
unset LUX_CONNECTOR_TOKEN
bun run lux connector run --config "$HOME/.lux/connector.json"
```

Keep the config file private. It contains the token. To replace a token, stop the connector, choose **Rotate token**, set `LUX_CONNECTOR_TOKEN` to the new value and run `bun run lux connector rotate --config "$HOME/.lux/connector.json"`. Unset the variable and restart the connector. For other commands, run `bun run lux connector --help`.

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
3. Start a scoped run. Verify the model, provider, and limits. Start a second investigation on the same branch and verify that it waits for the first to finish.
4. Confirm the defect with a separate verification context and no false finding on the correct endpoint.
5. Pause, resume, guide, and stop. Verify target-resource cleanup and provider cancellation.
6. Check private S3 storage, hashes, authenticated downloads, and denial without a session.
7. Check worker failure, uncertain creation, hard expiry, and provider cancellation failure. None may cause duplicate writes or false cleanup claims.
8. Confirm cron operation and inspect actual costs before raising limits.

Do not call the hosted system live-verified until these checks pass. Repository tests cannot prove real cloud permissions, quotas, OAuth configuration, or billing behavior.

## Internal benchmark records

Database administrators can mark individual repository runs for internal review. This optional setup has no dashboard or customer API. Install `scripts/internal-benchmarks.sql` once as the database owner after migrations. Keep the schema private. If the database uses a dedicated backup login, grant that trusted login `USAGE` on schema `lux_benchmarks` and `SELECT` on all its tables before the next backup. Verify a restore. Never grant the application role access.

Keep the JSON manifest and its reference index outside Git. Use one workspace per file. Each entry needs `internal: true`, the run and project UUIDs, full commit SHA, a source UUID, `versions` and `observations`. List second check run UUIDs in `checks`. Use an empty object for unknown versions and an empty array for missing observations. Supply the Lux commit and prompt digest only when known at run time. The digest of saved prompts identifies the rendered input separately.

Use the fields in `scripts/internal-benchmarks.ts` for manual observations. Give each event a stable UUID, actor and source reference. Use a finding code or an independently documented miss UUID. Record the event time in UTC when known. Keep the reviewer, original input, suggestion and corrected output references in the private index. A submitted commit can also identify a change. Record correctness with its reason, usefulness and fix acceptance independently. A merge alone establishes none of them. Add corrections as new events. These records carry no training permission.

Run `node scripts/internal-benchmarks.ts FILE --validate` offline. For database checks, set `LUX_BENCHMARK_DATABASE_URL` to the private schema owner's connection and `LUX_BENCHMARK_OWNER` to the exact workspace owner in a separate shell. Run with `--dry-run` to check identities without writing. Use `--apply` after approval. Repeat with the same manifest to refresh run facts and costs. Finding and evidence references resolve live. Sum estimates once per run and once per listed check, before joining observations. Missing amounts remain unknown.

Deleting a source run removes its benchmark records. Deleting a finding removes its observations. To withdraw a marker, remove the entry from the private manifest and delete the matching owner and run ID from `lux_benchmarks.runs`. Remove related private references under the same retention policy. Backups follow the database retention period.
