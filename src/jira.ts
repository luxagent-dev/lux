import { guardIssue, type IssuePayload } from "./issue-guard.ts";
import { messageLinks } from "./message-links.ts";
import { openPrivateRepository } from "./private-repositories.ts";
import { requireAccountNotDeleted } from "./account-status.ts";
import * as z from "zod";
import { appOrigin } from "./agent-oauth.ts";
import { ensure, UserError, type Finding } from "./domain.ts";
import { findingReportFields } from "./finding-report.ts";
import { safeRequest } from "./network.ts";
import type { PostgresStore } from "./postgres.ts";
import { localRuntime } from "./runtime.ts";
import { seal, unseal } from "./secrets.ts";

// Jira Cloud sites only. A local Lux may point at a loopback test server.
const siteSchema = z
  .string()
  .trim()
  .max(300)
  .transform((value, context) => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      url = new URL("invalid:");
    }
    const cloud =
      url.protocol === "https:" &&
      /^[a-z0-9][a-z0-9-]{0,62}\.atlassian\.net$/i.test(url.hostname) &&
      !url.port;
    const loopback =
      localRuntime() &&
      url.protocol === "http:" &&
      ["localhost", "127.0.0.1"].includes(url.hostname);
    if (
      (!cloud && !loopback) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !["", "/"].includes(url.pathname)
    ) {
      context.addIssue({
        code: "custom",
        message: "Use your Jira site, like https://your-team.atlassian.net.",
      });
      return z.NEVER;
    }
    return url.origin;
  });
export const jiraConnectionSchema = z
  .object({
    siteUrl: siteSchema,
    email: z.string().trim().email().max(320),
    apiToken: z.string().trim().min(8).max(512),
    projectKey: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z][A-Z0-9_]{1,9}$/, "Use a Jira project key, like WEB."),
  })
  .strict();
export const jiraIssueInputSchema = z.object({}).strict();
export const jiraRecoveryInput = jiraIssueInputSchema.extend({
  jiraKey: z
    .string()
    .trim()
    .toUpperCase()
    .max(40)
    .regex(/^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/)
    .optional(),
});

type Connection = {
  site_url: string;
  email: string;
  token_box: string;
  project_key: string;
  project_name: string;
  issue_type_id: string;
};
type PriorAttempt = {
  site_url: string;
  project_key: string;
  age_minutes: number;
};
const project = z.object({
  key: z.string(),
  name: z.string(),
  issueTypes: z
    .array(z.object({ id: z.string(), name: z.string(), subtask: z.boolean() }))
    .default([]),
});
const createdIssue = z.object({
  key: z.string().regex(/^[A-Z][A-Z0-9_]*-\d+$/),
});

class JiraRejection extends UserError {
  readonly jiraStatus: number;
  constructor(message: string, status: number, jiraStatus: number) {
    super(message, status);
    this.jiraStatus = jiraStatus;
  }
}

async function jiraRequest(
  site: string,
  email: string,
  token: string,
  method: string,
  path: string,
  body?: unknown,
) {
  let response;
  try {
    response = await safeRequest(`${site}${path}`, {
      method,
      headers: {
        accept: "application/json",
        authorization: `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      allowLocal: localRuntime(),
      signal: AbortSignal.timeout(12000),
      maxBytes: 500_000,
    });
  } catch (cause) {
    if (cause instanceof UserError) throw cause;
    throw new UserError("Jira is unavailable. Try again.", 502, { cause });
  }
  if (response.status === 401 || response.status === 403)
    throw new JiraRejection(
      "Jira rejected the email or API token. Check them and try again.",
      400,
      response.status,
    );
  if (response.status === 404)
    throw new JiraRejection(
      "Jira project not found. Check the project key.",
      400,
      response.status,
    );
  if ([400, 422, 429].includes(response.status))
    throw new JiraRejection("Jira rejected the request.", 502, response.status);
  ensure(
    response.status >= 200 && response.status < 300,
    "Jira rejected the request.",
    502,
  );
  return JSON.parse(response.bytes.toString() || "{}") as unknown;
}

function status(
  row?: Pick<Connection, "site_url" | "email" | "project_key" | "project_name">,
) {
  return row
    ? {
        connected: true as const,
        site: new URL(row.site_url).host,
        email: row.email,
        projectKey: row.project_key,
        projectName: row.project_name,
      }
    : { connected: false as const };
}

async function connection(store: PostgresStore) {
  return (
    await store.query(
      "SELECT site_url,email,token_box,project_key,project_name,issue_type_id FROM lux_jira_connections WHERE owner=$1",
      [store.owner],
    )
  ).rows[0] as Connection | undefined;
}

export async function jiraStatus(store: PostgresStore) {
  return status(await connection(store));
}

// Checks the token and project before saving, so a saved connection works.
export async function connectJira(store: PostgresStore, input: unknown) {
  const value = jiraConnectionSchema.parse(input);
  await requireAccountNotDeleted(store);
  const found = project.parse(
    await jiraRequest(
      value.siteUrl,
      value.email,
      value.apiToken,
      "GET",
      `/rest/api/3/project/${value.projectKey}`,
    ),
  );
  const types = found.issueTypes.filter((type) => !type.subtask);
  const issueType =
    types.find((type) => type.name.toLowerCase() === "bug") || types[0];
  ensure(issueType, "This Jira project has no issue types Lux can use.", 400);
  await store.query(
    `INSERT INTO lux_jira_connections(owner,site_url,email,token_box,project_key,project_name,issue_type_id)
     VALUES($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT(owner) DO UPDATE SET site_url=$2,email=$3,token_box=$4,project_key=$5,
       project_name=$6,issue_type_id=$7,routing_id=gen_random_uuid(),updated_at=now()`,
    [
      store.owner,
      value.siteUrl,
      value.email,
      seal(value.apiToken, `${store.owner}:jira:token`),
      found.key,
      found.name,
      issueType.id,
    ],
  );
  return jiraStatus(store);
}

// Removes the saved token. Issues already created stay in Jira and in Lux.
export async function disconnectJira(store: PostgresStore) {
  await store.query("DELETE FROM lux_jira_connections WHERE owner=$1", [
    store.owner,
  ]);
  return { connected: false as const };
}

export async function jiraLink(store: PostgresStore, findingId: string) {
  const [, links] = await Promise.all([
    store.get("finding", findingId),
    store.query(
      "SELECT issue_key,issue_url FROM lux_jira_links WHERE owner=$1 AND finding_id=$2",
      [store.owner, findingId],
    ),
  ]);
  const row = links.rows[0];
  return row
    ? { key: row.issue_key as string, url: row.issue_url as string }
    : null;
}

// What the finding page needs: the linked issue and where a new one would go.
// Members read the workspace owner's connection, never its email or token.
export async function findingJira(store: PostgresStore, findingId: string) {
  const [issue, row, attempt] = await Promise.all([
    jiraLink(store, findingId),
    connection(store),
    store.query(
      "SELECT FROM lux_jira_creations WHERE owner=$1 AND finding_id=$2",
      [store.owner, findingId],
    ),
  ]);
  const pending = !issue && !!attempt.rowCount;
  return {
    ...(pending ? { pending } : {}),
    issue:
      issue && row
        ? { ...issue, status: await issueStatus(store, row, issue.key) }
        : issue,
    project: row ? { key: row.project_key, name: row.project_name } : null,
  };
}

const issueStatusSchema = z.object({
  fields: z.object({
    status: z.object({
      name: z.string(),
      statusCategory: z.object({ key: z.string() }),
    }),
  }),
});

// Jira does not send issue updates to API token connections, so Lux reads the
// status only when someone opens the finding. A failed read shows no status.
async function issueStatus(store: PostgresStore, row: Connection, key: string) {
  try {
    const value = issueStatusSchema.parse(
      await jiraRequest(
        row.site_url,
        row.email,
        unseal(row.token_box, `${store.owner}:jira:token`),
        "GET",
        `/rest/api/3/issue/${encodeURIComponent(key)}?fields=status`,
      ),
    );
    return {
      name: value.fields.status.name,
      category: value.fields.status.statusCategory.key,
    };
  } catch {
    return null;
  }
}

const paragraph = (text: string) => ({
  type: "paragraph",
  content: text
    .split("\n")
    .flatMap((line, index) => [
      ...(index ? [{ type: "hardBreak" }] : []),
      ...(line ? [{ type: "text", text: line }] : []),
    ]),
});
const section = (heading: string, text?: string) =>
  text
    ? [
        {
          type: "heading",
          attrs: { level: 3 },
          content: [{ type: "text", text: heading }],
        },
        paragraph(text),
      ]
    : [];

export function jiraIssueSections(finding: Finding) {
  const safe = findingReportFields(finding);
  return [
    ...section("Impact", safe.impact),
    ...section("Expected", safe.expected),
    ...section("Actual", safe.actual),
    ...section("Reproduction steps", safe.steps),
    ...section("Root cause", safe.rootCause),
    ...section("Code", safe.sourceCode?.map(({ url }) => url).join("\n")),
    ...section("Suggested fix", safe.suggestedFix),
    ...section("Team note", safe.note),
  ];
}

// Jira stores the finding URL in a link mark, separate from the searchable text.
const mark = z.object({
  type: z.string(),
  attrs: z.object({ href: z.string().optional() }).optional(),
});
const inline = z.object({ marks: z.array(mark).optional() });
const block = z.object({ content: z.array(inline).optional() });
const description = z.object({ content: z.array(block) });
const searchPage = z.object({
  issues: z.array(
    createdIssue.extend({
      fields: z.object({ description: description.nullable() }),
    }),
  ),
  nextPageToken: z.string().min(1).optional(),
  isLast: z.boolean().optional(),
});

async function findIssue(
  row: Connection,
  token: string,
  projectKey: string,
  ageMinutes: number,
  sources: string[],
) {
  // Restrict the scan to the attempt, allowing for clock differences.
  const jql = [
    `project = ${JSON.stringify(projectKey)}`,
    'labels = "lux"',
    `created >= "-${ageMinutes + 5}m"`,
    ...(ageMinutes > 5 ? [`created <= "-${ageMinutes - 5}m"`] : []),
  ].join(" AND ");
  let nextPageToken: string | undefined;
  const deadline = Date.now() + 12000;
  do {
    const page = searchPage.parse(
      await jiraRequest(
        row.site_url,
        row.email,
        token,
        "POST",
        "/rest/api/3/search/jql",
        {
          jql: `${jql} ORDER BY created DESC`,
          fields: ["description"],
          maxResults: 25,
          nextPageToken,
        },
      ),
    );
    const match = page.issues.find(({ fields }) =>
      fields.description?.content.some((block) =>
        block.content?.some((node) =>
          node.marks?.some(
            (mark) =>
              mark.type === "link" &&
              mark.attrs?.href &&
              sources.includes(mark.attrs.href),
          ),
        ),
      ),
    );
    if (match) return match.key;
    nextPageToken = page.nextPageToken;
    ensure(
      nextPageToken || page.isLast !== false,
      "Jira is unavailable. Try again.",
      502,
    );
  } while (nextPageToken && Date.now() < deadline);
  ensure(!nextPageToken, "Jira is unavailable. Try again.", 502);
  return null;
}

// Refuse public spaces and ambiguous network failures. Only an explicit
// denial of anonymous access permits a routed send.
export async function requirePrivateJira(site: string, key: string) {
  const result = await safeRequest(
    `${site}/rest/api/3/project/${encodeURIComponent(key)}`,
    {
      method: "GET",
      headers: { accept: "application/json" },
      allowLocal: localRuntime(),
      signal: AbortSignal.timeout(6000),
      maxBytes: 500_000,
    },
  );
  ensure(
    result.status !== 408 && result.status !== 429 && result.status < 500,
    "Jira is unavailable. Try again.",
    502,
  );
  ensure(
    [401, 403, 404].includes(result.status),
    "Choose a Jira space that blocks anonymous access.",
    409,
  );
}

async function submitIssue(
  store: PostgresStore,
  row: Connection,
  finding: Finding,
  source: string,
  payload?: IssuePayload,
) {
  const safe = payload ?? findingReportFields(finding);
  return createdIssue.parse(
    await jiraRequest(
      row.site_url,
      row.email,
      unseal(row.token_box, `${store.owner}:jira:token`),
      "POST",
      "/rest/api/3/issue",
      {
        fields: {
          project: { key: row.project_key },
          issuetype: { id: row.issue_type_id },
          summary: safe.title.replaceAll("\n", " ").slice(0, 250),
          labels: ["lux"],
          description: {
            type: "doc",
            version: 1,
            content: [
              ...("body" in safe
                ? [paragraph(safe.body)]
                : [
                    paragraph(
                      `Severity: ${safe.severity}\nSurface: ${safe.surface}`,
                    ),
                    ...jiraIssueSections(finding),
                  ]),
              {
                type: "paragraph",
                content: [
                  {
                    type: "text",
                    text: "View finding in Lux",
                    marks: [{ type: "link", attrs: { href: source } }],
                  },
                ],
              },
            ],
          },
        },
      },
    ),
  );
}

export const jiraUnconfirmed =
  "Jira has not confirmed this request. Check Jira and link the issue by key.";
// Only a project on Jira has a place to enter the key.
export const jiraUnconfirmedElsewhere =
  "Jira has not confirmed this request. Check again, or choose Jira in Issue tracking to link it by key.";

// The key of an unconfirmed issue in the space it was sent to, or null once
// Jira has answered that the space has none. Anything else is an error.
export async function findSentJiraIssue(
  store: PostgresStore,
  findingId: string,
  unconfirmed: string,
) {
  const row = await connection(store);
  ensure(row, "Connect Jira in Settings first.", 409);
  const { rows } = await store.query(
    `SELECT site_url,project_key,
       floor(extract(epoch FROM clock_timestamp()-created_at)/60)::int AS age_minutes
     FROM lux_jira_creations WHERE owner=$1 AND finding_id=$2`,
    [store.owner, findingId],
  );
  const [prior] = rows;
  // Another site can't say whether the original one has the issue.
  ensure(prior && prior.site_url === row.site_url, unconfirmed, 409);
  const origin = appOrigin();
  const links = await messageLinks(origin, "jira", store, [findingId]);
  return findIssue(
    row,
    unseal(row.token_box, `${store.owner}:jira:token`),
    prior.project_key,
    prior.age_minutes,
    links.paths("finding", findingId).map((path) => origin + path),
  ).catch((cause: unknown) => {
    // A space the connection has left may refuse the search. That isn't a "no".
    if (
      prior.project_key !== row.project_key &&
      cause instanceof JiraRejection &&
      (cause.jiraStatus === 400 || cause.jiraStatus === 404)
    )
      throw new UserError(unconfirmed, 409, { cause });
    throw cause;
  });
}

export async function createJiraIssue(
  store: PostgresStore,
  findingId: string,
  input: unknown,
  checkAccess: () => Promise<void>,
  payload?: IssuePayload,
) {
  const { jiraKey } = jiraRecoveryInput.parse(input);
  const ids = [store.owner, findingId];
  const origin = appOrigin();
  const links = await messageLinks(origin, "jira", store, [findingId]);
  await openPrivateRepository(
    store,
    (await store.get("finding", findingId)).projectId,
  );
  const original = async (
    guard = payload && { ...payload, validate: async () => {} },
  ) => {
    await requireAccountNotDeleted(store);
    const finding = await store.get("finding", findingId);
    ensure(
      ["confirmed", "suspected"].includes(finding.status) &&
        !finding.duplicateOf,
      "Only an original finding can be sent to Jira.",
      409,
    );
    await guardIssue(store, finding, "jira", guard);
    return finding;
  };
  // Takes the account lock, so never call it while Jira answers.
  const check = async () => {
    await checkAccess();
    await original(payload);
  };
  const clear = () =>
    store.query(
      "DELETE FROM lux_jira_creations WHERE owner=$1 AND finding_id=$2",
      ids,
    );
  const save = (site: string, key: string, created = false) =>
    store.transaction(async () => {
      // The account or finding may have been deleted while Jira answered. An
      // issue Lux just created is saved even if its settings changed.
      await requireAccountNotDeleted(store);
      await store.get("finding", findingId);
      if (!created) await check();
      const url = `${site}/browse/${key}`;
      await store.query(
        `INSERT INTO lux_jira_links(owner,finding_id,issue_key,issue_url)
         VALUES($1,$2,$3,$4)`,
        [...ids, key, url],
      );
      await clear();
      return { key, url };
    });
  const saved = async () => {
    const link = await jiraLink(store, findingId);
    ensure(
      !link || !jiraKey || link.key === jiraKey,
      "This finding already has a Jira issue.",
      409,
    );
    return link;
  };
  // One request at a time asks Jira about this finding. The rest of the account
  // doesn't wait for Jira. A request that waited here uses the saved link.
  const asking = <T>(work: () => Promise<T>) =>
    store.withLock(`jira:${store.owner}:${findingId}`, async () => {
      const link = await saved();
      return link ? { link } : work();
    });
  // Commit the attempt before sending. An earlier attempt is never sent again:
  // an empty search cannot prove that a timed-out write failed.
  const attempt = await store.transaction(async () => {
    await check();
    const link = await saved();
    if (link) return { link };
    const row = await connection(store);
    ensure(row, "Connect Jira in Settings first.", 409);
    if (!jiraKey && !payload?.pending) {
      const { rows } = await store.query(
        `INSERT INTO lux_jira_creations(owner,finding_id,site_url,project_key,state)
         VALUES($1,$2,$3,$4,'creating') ON CONFLICT(owner,finding_id) DO NOTHING
         RETURNING created_at::text AS stamp`,
        [...ids, row.site_url, row.project_key],
      );
      if (rows[0]) return { stamp: rows[0].stamp as string };
    }
    const { rows } = await store.query(
      `SELECT site_url,project_key,
         floor(extract(epoch FROM clock_timestamp()-created_at)/60)::int AS age_minutes
       FROM lux_jira_creations WHERE owner=$1 AND finding_id=$2`,
      ids,
    );
    return { row, prior: rows[0] as PriorAttempt | undefined };
  });
  if (attempt.link) return attempt.link;
  const result = await asking(async () => {
    if (attempt.row) {
      const { row, prior } = attempt;
      const token = unseal(row.token_box, `${store.owner}:jira:token`);
      if (jiraKey) {
        // Recovery only attaches a verified key. It never repeats the POST.
        ensure(
          prior &&
            prior.site_url === row.site_url &&
            jiraKey.startsWith(prior.project_key + "-"),
          "Use the original Jira space and issue key.",
          409,
        );
        const found = createdIssue
          .extend({
            fields: z.object({ project: z.object({ key: z.string() }) }),
          })
          .parse(
            await jiraRequest(
              row.site_url,
              row.email,
              token,
              "GET",
              "/rest/api/3/issue/" +
                encodeURIComponent(jiraKey) +
                "?fields=project",
            ),
          );
        ensure(
          found.key === jiraKey &&
            found.fields.project.key === prior.project_key,
          "Choose an issue in the original Jira space.",
          409,
        );
        return { link: await save(row.site_url, jiraKey) };
      }
      const key =
        prior?.site_url === row.site_url &&
        (await findIssue(
          row,
          token,
          prior.project_key,
          prior.age_minutes,
          links.paths("finding", findingId).map((path) => origin + path),
        ).catch((error: unknown) => {
          if (
            prior.project_key !== row.project_key &&
            error instanceof JiraRejection &&
            (error.jiraStatus === 400 || error.jiraStatus === 404)
          )
            return null;
          throw error;
        }));
      ensure(key, jiraUnconfirmed, 409);
      return { link: await save(row.site_url, key) };
    }
    const finding = await original();
    const row = await connection(store);
    ensure(row, "Connect Jira in Settings first.", 409);
    ensure(
      (
        await store.query(
          `SELECT 1 FROM lux_jira_creations WHERE owner=$1 AND finding_id=$2
       AND site_url=$3 AND project_key=$4 AND created_at=$5 AND state='creating'`,
          [...ids, row.site_url, row.project_key, attempt.stamp],
        )
      ).rowCount,
      "Jira is unavailable. Try again.",
      502,
    );
    let created;
    try {
      created = await submitIssue(
        store,
        row,
        finding,
        payload?.sourceUrl ?? links.url("finding", findingId),
        payload,
      );
    } catch (error) {
      await store.transaction(async () => {
        if (error instanceof JiraRejection) await clear();
        else
          await store.query(
            "UPDATE lux_jira_creations SET state='uncertain',created_at=clock_timestamp() WHERE owner=$1 AND finding_id=$2",
            ids,
          );
      });
      return { error };
    }
    return { link: await save(row.site_url, created.key, true) };
  });
  if ("error" in result) throw result.error;
  return result.link;
}
