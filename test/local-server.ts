import { repositoryAgent } from "../src/repository-address.ts";
import { prepareVerification } from "../src/verification.ts";
import {
  agentVerificationDefault,
  saveAgentVerificationDefault,
  verificationMinutesSchema,
} from "../src/verification-settings.ts";
import {
  launchDefaultsSchema,
  launchDefaultsPatchSchema,
} from "../src/launch-defaults.ts";
import {
  verificationStatus,
  saveVerificationSettings,
} from "../src/verification-settings.ts";
import { fixReview } from "../src/fix-check.ts";
import { matchesRunHistory } from "../src/run-history.ts";
import { verifyFixInputSchema } from "../src/customer-inputs.ts";
import { projectSite, siteHost } from "../src/site.ts";
import { organizeAgent } from "../src/agent-organization.ts";
import { futureModelSettings } from "../src/agent-model-settings.ts";
import { sortAgents } from "../src/agent-order.ts";
import { runDetailSince } from "../src/run-detail-updates.ts";
import { runDetailQuery } from "../src/customer-inputs.ts";
import {
  historySelection,
  historyPage,
  historyRunSummary,
  type HistoryRow,
} from "../src/workspace-history.ts";
import { markFindingRead, presentFinding } from "../src/finding-reading.ts";
import {
  findingReproduction,
  recordingResponse,
} from "../src/finding-reproduction.ts";
import { displayActivity } from "../src/activity.ts";
import {
  saveRegression,
  regressionDetail,
  updateRegression,
  protectRegression,
} from "../src/regression-tests.ts";
import { regressionOutcome } from "../src/regression-result.ts";
import { groupFinding, groupingSchema } from "../src/finding-history.ts";
// Test fixture only. All interactive use goes through the Next.js app.
import {
  findingReport,
  saveAttachments,
  evidenceScreenshot,
} from "../src/finding-report.ts";
import { createRequire } from "node:module";
import { transform as transformCss } from "lightningcss";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import * as z from "zod";
import { reviewLocation } from "../src/review-route.ts";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
import { AgentsAPI } from "../src/provider.ts";
import { findingResolutions } from "../src/fix-check.ts";
import {
  summarizeWorkspace,
  workspaceSummaryQuerySchema,
} from "../src/workspace-summary.ts";
import { newBugFinding, repeatBugFinding } from "../src/bug-suggestions.ts";
import { defaultWorkflow } from "../src/finding-queue.ts";
import {
  agentSchema,
  projectSchema,
  projectPatchSchema,
  projectRevision,
  ensure,
  UserError,
  redact,
  MODEL,
  evidenceSummary,
  evidenceDetail,
  setupSchema,
  prepareProject,
  validateAgentProject,
  validationError,
} from "../src/domain.ts";
import { preflight } from "../src/preflight.ts";
import { editProject } from "../src/project-edit.ts";
import { themeScript } from "../web/theme-script.ts";
import { guardLuxTestSchedule } from "../src/self-test.ts";
import { quickstartDraft } from "../src/quickstart.ts";
import { quickstartApprovalSchema } from "../src/customer-inputs.ts";
import {
  initialScheduleTime,
  scheduleEnabled,
  validateSchedule,
} from "../src/schedule.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Production serves web/style.css through Next's CSS minifier, which can
// rewrite declarations (it once dropped `translate: none`). Browser checks
// must see the same CSS users get, so apply the same minifier and targets.
const nextTargets: string[] = createRequire(import.meta.url)(
  "next/dist/shared/lib/modern-browserslist-target.js",
);
function productionCss(source: Buffer) {
  const targets: Record<string, number> = {};
  for (const entry of nextTargets) {
    const [browser, version] = entry.split(" ") as [string, string];
    const [major = 0, minor = 0] = version.split(".").map(Number);
    targets[browser] = (major << 16) | (minor << 8);
  }
  return Buffer.from(
    transformCss({ filename: "style.css", code: source, minify: true, targets })
      .code,
  );
}

export async function createLux(
  options: {
    directory?: string;
    worker?: boolean;
    port?: number;
    boundedHistory?: boolean;
  } = {},
) {
  const store = new Store(
    options.directory || process.env.LUX_DATA_DIR || resolve(root, "data"),
  );
  const runner = new Runner(store, new AgentsAPI(process.env.OPENAI_API_KEY));
  const csrf = randomBytes(32).toString("base64url");
  let origin = "";
  let accountDefaults: { verificationMaxMinutes?: number } = {};
  function historyResult(raw: unknown) {
    const selection = historySelection("local-test", raw);
    const { input, position } = selection;
    const ceiling =
      position?.ceiling ||
      String(
        (
          store.db
            .prepare(
              "SELECT COALESCE(max(rowid),0) AS value FROM records WHERE kind=?",
            )
            .get(input.kind) as { value: number }
        ).value,
      );
    let records = store.db
      .prepare(
        `SELECT rowid AS position,data FROM records WHERE kind=? AND rowid<=? ${position && !(input.kind === "agent" && input.agentSort) ? `AND rowid${position.direction === "newer" ? ">" : "<"}?` : ""} ORDER BY rowid ${position?.direction === "newer" ? "ASC" : "DESC"}`,
      )
      .all(
        input.kind,
        ceiling,
        ...(position && !(input.kind === "agent" && input.agentSort)
          ? [position.before]
          : []),
      ) as {
      position: number;
      data: string;
    }[];
    if (input.kind === "agent" && input.agentSort) {
      const ordered = sortAgents(
        records.map((row) => JSON.parse(row.data)),
        input.agentSort,
      );
      records = ordered.map((agent, index) => ({
        position: ordered.length - index,
        data: JSON.stringify(agent),
      }));
      if (position)
        records = records.filter((row) =>
          position.direction === "newer"
            ? row.position > Number(position.before)
            : row.position < Number(position.before),
        );
      if (position?.direction === "newer") records.reverse();
    }
    const activeAgents =
      input.kind === "agent"
        ? sortAgents(store.list("agent"), "custom", "active")
        : [];
    const titles = new Map<string, string>();
    const counts = new Map<string, { fresh: number; repeat: number }>();
    if (input.kind === "run")
      for (const finding of store.list("finding")) {
        titles.set(finding.id, finding.title);
        const count = counts.get(finding.runId) ?? { fresh: 0, repeat: 0 };
        if (newBugFinding(finding)) count.fresh++;
        else if (repeatBugFinding(finding)) count.repeat++;
        counts.set(finding.runId, count);
      }
    const rows: HistoryRow[] = records

      .map((row) => {
        const data = JSON.parse(row.data);
        const summary =
          input.kind === "run"
            ? historyRunSummary(
                data,
                counts.get(data.id)?.fresh,
                counts.get(data.id)?.repeat,
              )
            : undefined;
        if (summary && !matchesRunHistory(summary, input)) return null;
        return {
          position: String(row.position),
          data: summary
            ? {
                ...summary,
                findingTitle: titles.get(
                  summary.repairFindingId ?? summary.fixCheck?.findingId ?? "",
                ),
              }
            : input.kind === "agent"
              ? {
                  ...data,
                  canMoveUp:
                    !data.archivedAt && data.id !== activeAgents[0]?.id,
                  canMoveDown:
                    !data.archivedAt && data.id !== activeAgents.at(-1)?.id,
                }
              : data,
        };
      })
      .filter((row) => row !== null)
      .filter(
        ({ data }) =>
          (!input.agentStatus ||
            input.agentStatus === "all" ||
            Boolean(data.archivedAt) === (input.agentStatus === "archived")) &&
          (!input.projectId ||
            (input.kind === "project" ? data.id : data.projectId) ===
              input.projectId) &&
          (!input.agentId || data.agentId === input.agentId) &&
          (!input.search ||
            JSON.stringify(data)
              .toLowerCase()
              .includes(input.search.toLowerCase())) &&
          (!input.name ||
            String(data.name).toLowerCase() === input.name.toLowerCase()),
      );
    return historyPage(rows.slice(0, input.pageSize + 1), selection, ceiling);
  }

  function send(response: ServerResponse, status: number, data: unknown) {
    response.writeHead(status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    response.end(JSON.stringify(data));
  }
  async function body(request: IncomingMessage): Promise<unknown> {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      size += chunk.length;
      ensure(size <= 128000, "Request body too large.", 413);
      chunks.push(chunk);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString());
    } catch {
      throw new UserError("Invalid JSON.");
    }
  }
  const server = createServer(async (request, response) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    try {
      ensure(
        request.headers.host === new URL(origin).host,
        "Invalid host.",
        403,
      );
      const url = new URL(request.url || "/", origin),
        path = url.pathname;
      if (path.startsWith("/api/")) {
        ensure(
          !request.headers.origin || request.headers.origin === origin,
          "Cross-origin access is not permitted.",
          403,
        );
        ensure(
          !request.headers["sec-fetch-site"] ||
            ["same-origin", "none"].includes(
              String(request.headers["sec-fetch-site"]),
            ),
          "Cross-site access is not permitted.",
          403,
        );
        if (request.method !== "GET") {
          const token = Buffer.from(
            String(request.headers["x-lux-csrf"] || ""),
          );
          ensure(
            token.length === csrf.length &&
              timingSafeEqual(token, Buffer.from(csrf)),
            "Reload the dashboard before making changes.",
            403,
          );
          ensure(
            request.headers["content-type"]?.startsWith("application/json"),
            "Use JSON requests.",
            415,
          );
        }
        if (path === "/api/history/search" && request.method === "POST")
          return send(response, 200, historyResult(await body(request)));
        const readEntity = path.match(
          /^\/api\/(agents|projects)\/([a-f0-9-]+)$/,
        );
        if (readEntity && request.method === "GET")
          return send(
            response,
            200,
            store.get(
              readEntity[1] === "agents" ? "agent" : "project",
              readEntity[2]!,
            ),
          );
        if (path === "/api/state" && request.method === "GET") {
          const revision = String(
            (
              store.db.prepare("SELECT total_changes() AS value").get() as {
                value: number;
              }
            ).value,
          );
          if (url.searchParams.get("revision") === revision)
            return send(response, 200, { revision, unchanged: true });
          return send(response, 200, {
            revision,
            csrf,
            model: MODEL,
            keyPresent: Boolean(process.env.OPENAI_API_KEY),
            ...(options.boundedHistory
              ? {
                  bounded: true,
                  history: Object.fromEntries(
                    ["project", "agent", "run", "finding"].map((kind) => [
                      kind,
                      {
                        nextCursor: historyResult({ kind, pageSize: 100 })
                          .nextCursor,
                      },
                    ]),
                  ),
                }
              : {}),
            projects: options.boundedHistory
              ? historyResult({ kind: "project", pageSize: 100 }).items
              : store.list("project"),
            agents: options.boundedHistory
              ? historyResult({ kind: "agent", pageSize: 100 }).items
              : store.list("agent"),
            runs: options.boundedHistory
              ? historyResult({ kind: "run", pageSize: 100 }).items
              : store
                  .list("run")
                  .map(
                    ({
                      snapshot,
                      prompts: _prompts,
                      fixCheck: _fixCheck,
                      ...run
                    }) => ({
                      ...run,
                      fixCheck: run.nativeCheck || _fixCheck,
                      repairFindingId: run.repair?.findingId,
                      projectId: snapshot.project.id,
                      agentName: snapshot.agent.name,
                      ...(snapshot.agent.regression
                        ? { regressionResult: regressionOutcome(run) }
                        : {}),
                    }),
                  ),
            findings: findingResolutions(
              store.list("finding"),
              store.list("run"),
            ).map((finding) => ({
              ...finding,
              newBug: newBugFinding(finding),
            })),
          });
        }
        if (
          /^\/api\/projects\/[a-f0-9-]+\/api-tokens$/.test(path) &&
          request.method === "GET"
        )
          return send(response, 200, []);
        if (path === "/api/findings/workspaces" && request.method === "GET")
          return send(response, 200, [
            {
              owner: "local-test",
              role: "owner",
              name: "My queue",
              current: true,
            },
          ]);
        if (path === "/api/findings/notifications" && request.method === "GET")
          return send(response, 200, []);
        if (path === "/api/findings/team" && request.method === "GET")
          return send(response, 200, { members: [] });
        const readId = path.match(
          /^\/api\/findings\/([a-f0-9-]{36})\/read$/,
        )?.[1];
        if (readId && request.method === "PUT")
          return send(
            response,
            200,
            await markFindingRead(store, readId, "local-test"),
          );
        const reproduction = path.match(
          /^\/api\/findings\/([a-f0-9-]{36})\/(reproduction|recording)$/,
        );
        if (reproduction && request.method === "GET") {
          const value = await findingReproduction(store, reproduction[1]!);
          if (reproduction[2] === "recording") {
            const media = recordingResponse(
              value.recording,
              request.headers.range || null,
            );
            response.writeHead(media.status, Object.fromEntries(media.headers));
            response.end(Buffer.from(await media.arrayBuffer()));
            return;
          }
          return send(response, 200, value.detail);
        }
        if (path === "/api/summary" && request.method === "GET")
          return send(
            response,
            200,
            summarizeWorkspace(
              findingResolutions(store.list("finding"), store.list("run")),
              store.list("run"),
              defaultWorkflow
                .filter((state) => state.category !== "open")
                .map((state) => state.key),
              workspaceSummaryQuerySchema.parse(
                Object.fromEntries(url.searchParams),
              ).timeZone,
            ),
          );
        if (path === "/api/findings/search" && request.method === "POST") {
          const query = z
            .object({
              page: z.number().default(1),
              pageSize: z.number().default(50),
              actionableOnly: z.boolean().default(false),
              unreadOnly: z.boolean().default(false),
              feedStatus: z.enum(["needs_review", "reviewed"]).optional(),
              search: z.string().default(""),
              projectId: z.string().optional(),
              projectIds: z.array(z.string()).optional(),
              site: z.string().optional(),
            })
            .passthrough()
            .parse(await body(request));
          const findings = store.list("finding");
          const projects = store.list("project");
          const siteProjects = new Set(
            projects
              .filter(
                (project) =>
                  !query.site ||
                  projectSite(project.origin) === siteHost(query.site),
              )
              .map((project) => project.id),
          );
          const items = findings
            .sort(
              (a, b) =>
                b.createdAt.localeCompare(a.createdAt) ||
                b.id.localeCompare(a.id),
            )
            .filter((finding) => finding.status !== "duplicate")
            .filter(
              (finding) => !query.unreadOnly || !finding.readBy?.["local-test"],
            )
            .filter(
              (finding) =>
                !query.actionableOnly ||
                (["confirmed", "suspected"].includes(finding.status) &&
                  !!finding.impact?.trim() &&
                  !!finding.suggestedFix?.trim() &&
                  finding.evidenceIds.length > 0 &&
                  (query.feedStatus === "reviewed" ||
                    finding.resolution !== "fixed")),
            )
            .filter(
              (finding) =>
                (!query.projectId || finding.projectId === query.projectId) &&
                (!query.projectIds ||
                  query.projectIds.includes(finding.projectId)) &&
                (!query.site || siteProjects.has(finding.projectId)),
            )
            .filter(
              (finding) =>
                !query.search ||
                JSON.stringify(finding)
                  .toLowerCase()
                  .includes(query.search.toLowerCase()),
            )
            .filter(
              (finding) =>
                !query.feedStatus ||
                (query.feedStatus === "reviewed"
                  ? ["fixed", "invalid", "duplicate"].includes(
                      finding.queueState || "",
                    ) || finding.resolution === "fixed"
                  : !["fixed", "invalid", "duplicate"].includes(
                      finding.queueState || "",
                    )),
            )
            .map((finding) => ({
              ...presentFinding(finding, "local-test"),
              hasRecording: finding.evidenceIds.some(
                (id) => !!store.get("evidence", id).observation.recording,
              ),
              projectName: store.get("project", finding.projectId).name,
              observationCount: findings.filter(
                (item) =>
                  (item.duplicateOf || item.id) ===
                  (finding.duplicateOf || finding.id),
              ).length,
              queueState: finding.queueState || "triage",
              priority: finding.priority || "normal",
            }));
          const open = findings.filter(
            (finding) =>
              finding.status !== "duplicate" &&
              !["fixed", "invalid", "duplicate"].includes(
                finding.queueState || "",
              ),
          );
          return send(response, 200, {
            items: items.slice(
              (query.page - 1) * query.pageSize,
              query.page * query.pageSize,
            ),
            page: query.page,
            pageSize: query.pageSize,
            total: items.length,
            unread: items.filter((item) => !item.readAt).length,
            openCount: open.length,
            workflow: defaultWorkflow,
            tags: [],
            projects: projects.map((project) => ({
              ...project,
              openCount: open.filter((item) => item.projectId === project.id)
                .length,
            })),
          });
        }
        const groupingId = path.match(
          /^\/api\/findings\/([a-f0-9-]{36})\/group$/,
        )?.[1];
        const queueFindingId = path.match(
          /^\/api\/findings\/([a-f0-9-]{36})\/queue$/,
        )?.[1];
        if (queueFindingId && request.method === "GET") {
          const finding = store.get("finding", queueFindingId);
          const project = store.get("project", finding.projectId);
          return send(response, 200, {
            workspaceOwner: "local-test",
            canVerify: true,
            finding: {
              ...findingResolutions([finding], store.list("run"))[0],
              projectName: project.name,
              queueState: finding.queueState || "triage",
              priority: finding.priority || "normal",
              assigneeId: finding.assigneeId || null,
            },
            groupingFindings: store
              .list("finding")
              .filter(
                (item) =>
                  item.projectId === finding.projectId &&
                  ["confirmed", "duplicate"].includes(item.status),
              )
              .map(
                ({
                  id,
                  projectId,
                  status,
                  title,
                  surface,
                  createdAt,
                  observedAt,
                  duplicateOf,
                  regressionOf,
                  duplicateReason,
                }) => ({
                  id,
                  projectId,
                  status,
                  title,
                  surface,
                  createdAt,
                  observedAt,
                  duplicateOf,
                  regressionOf,
                  duplicateReason,
                }),
              ),
            activity: [],
            workflow: defaultWorkflow,
          });
        }
        if (groupingId && request.method === "PUT")
          return send(
            response,
            200,
            await groupFinding(
              store,
              groupingId,
              groupingSchema.parse(await body(request)),
            ),
          );
        const regressionFinding = path.match(
          /^\/api\/findings\/([a-f0-9-]{36})\/regression$/,
        )?.[1];
        if (regressionFinding && request.method === "POST") {
          z.object({})
            .strict()
            .parse(await body(request));
          return send(
            response,
            201,
            await saveRegression(store, regressionFinding),
          );
        }
        if (path === "/api/regressions" && request.method === "GET")
          return send(
            response,
            200,
            store.list("agent").filter((agent) => agent.regression),
          );
        const regressionId = path.match(
          /^\/api\/regressions\/([a-f0-9-]{36})$/,
        )?.[1];
        if (regressionId && request.method === "GET")
          return send(
            response,
            200,
            await regressionDetail(store, regressionId),
          );
        if (regressionId && request.method === "PUT")
          return send(
            response,
            200,
            await updateRegression(store, regressionId, await body(request)),
          );
        const fixFinding = path.match(
          /^\/api\/findings\/([a-f0-9-]{36})\/verify-fix$/,
        )?.[1];
        if (fixFinding && ["GET", "POST"].includes(request.method || "")) {
          const input =
            request.method === "POST"
              ? verifyFixInputSchema.parse(await body(request))
              : {};
          const minutes = new URL(request.url || "/", origin).searchParams.get(
            "maxMinutes",
          );
          const prepared = await prepareVerification(
            store,
            fixFinding,
            accountDefaults,
            request.method === "POST"
              ? input.maxMinutes
              : minutes === null
                ? undefined
                : verificationMinutesSchema.parse(Number(minutes)),
          );
          if (request.method === "GET")
            return send(response, 200, fixReview(prepared));
          fixReview(prepared, input.revision);
          return send(
            response,
            201,
            await runner.startRun(prepared.snapshot.agent.id, false, prepared),
          );
        }
        if (path === "/api/account/launch-defaults") {
          if (request.method === "GET")
            return send(response, 200, accountDefaults);
          const input = (
            request.method === "PUT"
              ? launchDefaultsSchema
              : launchDefaultsPatchSchema
          ).parse(await body(request));
          accountDefaults = launchDefaultsSchema.parse(
            Object.fromEntries(
              Object.entries({
                ...(request.method === "PATCH" ? accountDefaults : {}),
                ...input,
              }).filter(([, value]) => value !== null),
            ),
          );
          return send(response, 200, accountDefaults);
        }
        const verificationAgent = path.match(
          /^\/api\/agents\/([a-f0-9-]{36})\/verification-defaults$/,
        )?.[1];
        if (
          verificationAgent &&
          ["GET", "PUT"].includes(request.method || "")
        ) {
          if (request.method === "PUT")
            await saveAgentVerificationDefault(
              store,
              verificationAgent,
              await body(request),
            );
          return send(
            response,
            200,
            await agentVerificationDefault(
              store,
              verificationAgent,
              accountDefaults.verificationMaxMinutes,
            ),
          );
        }
        const verificationProject = path.match(
          /^\/api\/projects\/([a-f0-9-]{36})\/verification$/,
        )?.[1];
        if (verificationProject && request.method === "GET")
          return send(
            response,
            200,
            await verificationStatus(store, verificationProject),
          );
        if (verificationProject && request.method === "PUT")
          return send(
            response,
            200,
            await saveVerificationSettings(
              store,
              verificationProject,
              await body(request),
            ),
          );
        if (path === "/api/projects" && request.method === "POST") {
          const input = projectSchema.parse(await body(request));
          return send(
            response,
            201,
            await store.transaction(async () =>
              store.insert(
                "project",
                prepareProject(input, store.list("project")),
              ),
            ),
          );
        }
        if (path === "/api/quickstart/plan" && request.method === "POST")
          return send(response, 200, quickstartDraft(await body(request)));
        if (path === "/api/quickstart/approve" && request.method === "POST") {
          const input = quickstartApprovalSchema.parse(await body(request));
          ensure(
            !input.credentials.length,
            "The local server does not store software credentials.",
          );
          return send(
            response,
            201,
            await store.transaction(async () => {
              const project =
                store
                  .list("project")
                  .find((item) => item.origin === input.project.origin) ||
                store.insert(
                  "project",
                  prepareProject(input.project, store.list("project")),
                );
              const agentInput = {
                ...repositoryAgent(input.agent, project, store.list("agent")),
                projectId: project.id,
              };
              validateAgentProject(agentInput, project);
              return { project, agent: store.insert("agent", agentInput) };
            }),
          );
        }
        if (path === "/api/setup" && request.method === "POST") {
          const input = setupSchema.parse(await body(request));
          return send(
            response,
            201,
            await store.transaction(async () => {
              guardLuxTestSchedule(store.active(), input.agent);
              const project =
                (input.reuseProject &&
                  store
                    .list("project")
                    .find((p) => p.origin === input.project.origin)) ||
                store.insert(
                  "project",
                  prepareProject(input.project, store.list("project")),
                );
              const agentInput = {
                ...repositoryAgent(input.agent, project, store.list("agent")),
                projectId: project.id,
              };
              validateSchedule(agentInput);
              ensure(
                !scheduleEnabled(agentInput) || initialScheduleTime(agentInput),
                "This schedule has no future run.",
              );
              validateAgentProject(agentInput, project);
              const agent = store.insert("agent", {
                ...agentInput,
                nextRunAt: initialScheduleTime(agentInput),
              });
              return {
                project,
                agent,
                ...(input.start
                  ? { run: await runner.startRun(agent.id) }
                  : {}),
              };
            }),
          );
        }
        if (path === "/api/agents" && request.method === "GET")
          return send(response, 200, store.list("agent"));
        if (path === "/api/agents" && request.method === "POST") {
          const input = agentSchema.parse(await body(request));
          validateSchedule(input);
          ensure(
            !scheduleEnabled(input) || initialScheduleTime(input),
            "This schedule has no future run.",
          );
          const project = store.get("project", input.projectId);
          guardLuxTestSchedule(store.active(), input);
          validateAgentProject(input, project);
          return send(
            response,
            201,
            store.insert("agent", {
              ...input,
              nextRunAt: initialScheduleTime(input),
            }),
          );
        }
        const organizationMatch = path.match(
          /^\/api\/agents\/([a-f0-9-]+)\/organization$/,
        );
        if (organizationMatch && request.method === "POST")
          return send(
            response,
            200,
            await organizeAgent(
              store,
              organizationMatch[1]!,
              await body(request),
            ),
          );
        const agentMatch = path.match(/^\/api\/agents\/([a-f0-9-]+)(\/runs)?$/);
        if (agentMatch) {
          const id = agentMatch[1]!;
          if (request.method === "POST" && agentMatch[2])
            return send(response, 201, await runner.startRun(id));
          if (request.method === "PUT" && !agentMatch[2]) {
            const input = agentSchema.parse(await body(request));
            const future = futureModelSettings(store.get("agent", id), input);
            if (future)
              return send(response, 200, store.update("agent", id, future));
            if (id) protectRegression(store.get("agent", id), input);
            validateSchedule(input);
            guardLuxTestSchedule(store.active(), input);
            ensure(
              !scheduleEnabled(input) || initialScheduleTime(input),
              "This schedule has no future run.",
            );
            const project = store.get("project", input.projectId);
            ensure(
              input.mcpTools.every((t) =>
                project.mcps.some((c) =>
                  c.tools.some((tool) => `${c.name}/${tool}` === t),
                ),
              ),
              "Select MCP tools configured for this project.",
            );
            return send(
              response,
              200,
              store.update("agent", id, {
                ...input,
                software: input.software,
                cronExpression: input.cronExpression,
                scheduleStartAt: input.scheduleStartAt,
                scheduleEndAt: input.scheduleEndAt,
                maxScheduledRuns: input.maxScheduledRuns,
                maxScheduledMinutes: input.maxScheduledMinutes,
                maxScheduledCostCents: input.maxScheduledCostCents,
                nextRunAt: initialScheduleTime(input),
              }),
            );
          }
        }
        const preflightMatch = path.match(
          /^\/api\/agents\/([a-f0-9-]+)\/preflight$/,
        );
        if (preflightMatch && request.method === "POST") {
          const result = await preflight(
            store,
            preflightMatch[1]!,
            async (_project, names) => names.every((name) => process.env[name]),
          );
          if (!process.env.OPENAI_API_KEY && !result.agent.regression)
            result.checks.unshift({
              label: "OpenAI access",
              status: "fail",
              detail: "Set OPENAI_API_KEY before this run.",
            });
          return send(response, 200, {
            ready:
              result.ready &&
              !result.checks.some((check) => check.status === "fail"),
            model: result.agent.regression
              ? undefined
              : result.agent.model || MODEL,
            checks: result.checks,
            reservation: {
              minutes: result.agent.maxMinutes,
              actions: result.agent.maxActions,
              maxCostCents: result.agent.maxCostCents || 0,
            },
          });
        }
        const findingMatch = path.match(
          /^\/api\/findings\/([a-f0-9-]+)\/(attachments|report)$/,
        );
        if (findingMatch) {
          if (request.method === "PUT" && findingMatch[2] === "attachments")
            return send(
              response,
              200,
              await saveAttachments(
                store,
                findingMatch[1]!,
                await body(request),
              ),
            );
          if (request.method === "GET" && findingMatch[2] === "report") {
            const report = await findingReport(store, findingMatch[1]!);
            response.setHeader(
              "Content-Disposition",
              `attachment; filename="finding-${findingMatch[1]}.json"`,
            );
            return send(response, 200, report);
          }
        }
        const screenshotMatch = path.match(
          /^\/api\/evidence\/([a-f0-9-]+)\/screenshot$/,
        );
        if (screenshotMatch && request.method === "GET") {
          const image = evidenceScreenshot(
            store.get("evidence", screenshotMatch[1]!),
          );
          response.writeHead(200, {
            "Content-Type": "image/jpeg",
            "Cache-Control": "no-store",
          });
          return response.end(image);
        }
        const evidenceMatch = path.match(/^\/api\/evidence\/([a-f0-9-]+)$/);
        if (evidenceMatch && request.method === "GET")
          return send(
            response,
            200,
            evidenceDetail(store.get("evidence", evidenceMatch[1]!)),
          );
        const runMatch = path.match(
          /^\/api\/runs\/([a-f0-9-]+)(?:\/(control|export|revision|trace|logs))?$/,
        );
        if (runMatch) {
          const id = runMatch[1]!,
            run = store.get("run", id);
          const revision = () =>
            createHash("sha256")
              .update(
                JSON.stringify([
                  run,
                  (
                    [
                      "event",
                      "evidence",
                      "finding",
                      "coverage",
                      "resource",
                    ] as const
                  ).map((kind) => store.forRun(kind, id)),
                ]),
              )
              .digest("hex");
          if (request.method === "GET" && runMatch[2] === "revision")
            return send(response, 200, {
              state: run.state,
              revision: revision(),
            });
          if (request.method === "POST" && runMatch[2] === "control") {
            const data = z
              .object({
                command: z.enum(["pause", "resume", "stop", "message"]),
                message: z.string().max(10000).optional(),
              })
              .parse(await body(request));
            return send(
              response,
              200,
              await runner.control(id, data.command, data.message),
            );
          }
          if (request.method === "GET") {
            if (runMatch[2] === "logs") {
              const { runLogPage } = await import("../src/run-logs.ts");
              return send(
                response,
                200,
                runLogPage(
                  store.forRun("evidence", id, false),
                  store.forRun("finding", id),
                  Object.fromEntries(
                    new URL(request.url!, "http://local").searchParams,
                  ),
                ),
              );
            }
            if (runMatch[2] === "trace") {
              const { traceExport } = await import("../src/traces.ts");
              return send(
                response,
                200,
                traceExport(run, store.forRun("evidence", id)),
              );
            }
            if (runMatch[2] === "export")
              response.setHeader(
                "Content-Disposition",
                `attachment; filename="lux-${id}.json"`,
              );
            const evidence = store.forRun("evidence", id);
            const after =
              runMatch[2] === "export"
                ? undefined
                : runDetailQuery.parse(
                    Object.fromEntries(
                      new URL(request.url!, "http://local").searchParams,
                    ),
                  ).after;
            return send(
              response,
              200,
              await runDetailSince(
                {
                  ...(runMatch[2] === "export" ? {} : { revision: revision() }),
                  run,
                  events: displayActivity(store.forRun("event", id), evidence),
                  evidence:
                    runMatch[2] === "export"
                      ? evidence
                      : evidence.map(evidenceSummary),
                  findings: findingResolutions(
                    store.list("finding"),
                    store.list("run"),
                  ).filter((f) => f.runId === id),
                  coverage: store.forRun("coverage", id),
                  resources: store.forRun("resource", id),
                },
                after,
              ),
            );
          }
        }
        const entity = path.match(/^\/api\/(projects|agents)\/([a-f0-9-]+)$/);
        if (entity?.[1] === "projects" && request.method === "PATCH") {
          const id = entity[2]!;
          const patch = projectPatchSchema.parse(await body(request));
          const current = store.get("project", id);
          const expected = request.headers["if-match"];
          ensure(
            !expected || expected === projectRevision(current),
            "This project changed. Review it again.",
            412,
          );
          const { next, accessChanged } = editProject(
            current,
            patch,
            store.list("project").filter((p) => p.id !== id),
            store.list("agent").filter((a) => a.projectId === id),
          );
          ensure(
            !accessChanged ||
              !store.active().some((run) => run.snapshot.project.id === id),
            "Stop project runs and finish cleanup before changing saved access.",
            409,
          );
          return send(response, 200, store.update("project", id, next));
        }
        if (entity && request.method === "DELETE") {
          const kind = entity[1] === "projects" ? "project" : "agent",
            id = entity[2]!;
          store.get(kind, id);
          const runs = store
            .list("run")
            .filter((run) =>
              kind === "project"
                ? run.snapshot.project.id === id
                : run.agentId === id,
            );
          ensure(
            !runs.some((run) =>
              store
                .forRun("resource", run.id)
                .some((resource) => resource.state !== "complete"),
            ),
            "Finish and verify resource cleanup before deletion.",
            409,
          );
          ensure(
            !store
              .active()
              .some((run) =>
                kind === "project"
                  ? run.snapshot.project.id === id
                  : run.agentId === id,
              ),
            "Stop unfinished runs before deletion.",
            409,
          );
          if (kind === "project")
            ensure(
              !store.list("agent").some((agent) => agent.projectId === id),
              "Delete the project's agents first.",
              409,
            );
          store.remove(kind, id);
          return send(response, 200, {
            deleted: true,
            retained: "Historical run records and evidence",
          });
        }
        throw new UserError("Route not found.", 404);
      }
      ensure(request.method === "GET", "Method not allowed.", 405);
      const files: Record<string, [string, string]> = {
        "/": ["web/index.html", "text/html"],
        "/app.css": ["dist/web/app.css", "text/css"],
        "/kumo.css": ["dist/web/kumo.css", "text/css"],
        "/style.css": ["web/style.css", "text/css"],
        "/workspace.css": ["web/workspace.css", "text/css"],
        "/dialog/dialog.css": ["web/dialog/dialog.css", "text/css"],
        "/fix-review.css": ["web/fix-review.css", "text/css"],
        "/finding-marks.css": ["web/finding-marks.css", "text/css"],
        ...Object.fromEntries(
          ["Inter", "InstrumentSans"].map((name) => [
            `/app/homepage/fonts/${name}.woff2`,
            [`app/homepage/fonts/${name}.woff2`, "font/woff2"],
          ]),
        ),
        "/app.js": ["dist/web/app.js", "text/javascript"],
        "/model-providers/openai-white.svg": [
          "public/model-providers/openai-white.svg",
          "image/svg+xml",
        ],
        "/model-providers/openai-black.svg": [
          "public/model-providers/openai-black.svg",
          "image/svg+xml",
        ],
        "/model-providers/claude.svg": [
          "public/model-providers/claude.svg",
          "image/svg+xml",
        ],
        "/model-providers/gemini.png": [
          "public/model-providers/gemini.png",
          "image/png",
        ],
        "/logo.png": ["public/logo.png", "image/png"],
        "/brand/lux-logo-black.png": [
          "public/brand/lux-logo-black.png",
          "image/png",
        ],
        "/brand/lux-logo-white.png": [
          "public/brand/lux-logo-white.png",
          "image/png",
        ],
        "/brand/lux-avatar.png": ["public/brand/lux-avatar.png", "image/png"],
        "/integrations/linear/logo-dark.svg": [
          "public/integrations/linear/logo-dark.svg",
          "image/svg+xml",
        ],
        "/integrations/linear/logo-light.svg": [
          "public/integrations/linear/logo-light.svg",
          "image/svg+xml",
        ],
      };
      if (path === "/theme.js") {
        response.writeHead(200, {
          "Content-Type": "text/javascript",
          "Cache-Control": "no-cache",
        });
        response.end(themeScript);
        return;
      }
      const file = /^\/chunks\/[a-zA-Z0-9_-]+\.js$/.test(path)
        ? ([`dist/web${path}`, "text/javascript"] as [string, string])
        : files[path === "/search" || reviewLocation(path) ? "/" : path];
      ensure(file, "Not found.", 404);
      const source = await readFile(resolve(root, file[0]));
      const contents =
        file[1] === "text/css" && path !== "/kumo.css"
          ? productionCss(source)
          : source;
      response.writeHead(200, {
        "Content-Type": file[1],
        "Cache-Control": "no-cache",
        ...(request.headers["accept-encoding"]?.includes("gzip")
          ? { "Content-Encoding": "gzip", Vary: "Accept-Encoding" }
          : {}),
      });
      response.end(
        request.headers["accept-encoding"]?.includes("gzip")
          ? gzipSync(contents)
          : contents,
      );
    } catch (error) {
      const status =
        error instanceof UserError
          ? error.status
          : error instanceof z.ZodError
            ? 400
            : 500;
      const message =
        error instanceof z.ZodError
          ? validationError(error)
          : error instanceof UserError
            ? error.message
            : "Request failed. Check the server or API connection.";
      send(response, status, { error: redact(message) });
      if (status === 500)
        console.error(
          redact(error instanceof Error ? error.message : "Server error"),
        );
    }
  });
  await new Promise<void>((resolve) =>
    server.listen(
      options.port ?? Number(process.env.PORT || 3100),
      "127.0.0.1",
      resolve,
    ),
  );
  const address = server.address();
  ensure(address && typeof address !== "string", "Server address unavailable.");
  origin = `http://127.0.0.1:${address.port}`;
  if (options.worker !== false) await runner.begin();
  return {
    server,
    store,
    runner,
    origin,
    close: async () => {
      await runner.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      store.close();
    },
  };
}
