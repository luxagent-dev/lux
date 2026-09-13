import {
  findingReport,
  saveAttachments,
  evidenceScreenshot,
} from "./finding-report.ts";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { PostgresStore } from "./postgres.ts";
import {
  ensure,
  UserError,
  MODEL,
  agentSchema,
  redact,
  evidenceSummary,
} from "./domain.ts";
import { seal } from "./secrets.ts";
import {
  enqueue,
  command,
  missingServices,
  validateTestAgent,
  usageLedger,
} from "./hosted-runs.ts";
import {
  createToken,
  requiredScope,
  requireSchedulePermission,
} from "./customer-access.ts";
import type { CustomerAccess } from "./customer-access.ts";
import { customerLifecycle, hostedProject } from "./customer-lifecycle.ts";
import { customerGuide } from "./customer-guide.ts";
import {
  OpenAIKeyError,
  openaiKeyStatus,
  saveOpenAIKey,
  deleteOpenAIKey,
} from "./account-openai.ts";
import { findingResolutions } from "./fix-check.ts";

export function csrf(owner: string) {
  ensure(process.env.LUX_CSRF_SECRET, "LUX_CSRF_SECRET is required.", 503);
  return createHmac("sha256", process.env.LUX_CSRF_SECRET)
    .update(owner)
    .digest("hex");
}
export async function jsonBody(request: Request, limit = 128000) {
  ensure(
    request.headers.get("content-type")?.startsWith("application/json"),
    "Use JSON requests.",
    415,
  );
  const reader = request.body?.getReader();
  ensure(reader, "Request body is required.");
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      ensure(size <= limit, "Request body too large.", 413);
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    throw new UserError("Invalid JSON.");
  }
}
export function failure(error: unknown) {
  const status =
    error instanceof UserError
      ? error.status
      : error instanceof z.ZodError
        ? 400
        : 500;
  return Response.json(
    {
      ...(error instanceof OpenAIKeyError ? { code: error.code } : {}),
      error:
        status === 500
          ? "Request failed. Check the service configuration."
          : error instanceof z.ZodError
            ? "Invalid request fields."
            : redact((error as Error).message),
    },
    { status, headers: { "Cache-Control": "no-store" } },
  );
}
export async function hostedAPI(
  request: Request,
  owner: string,
  access?: CustomerAccess,
  sharedStore?: PostgresStore,
) {
  const store = sharedStore || new PostgresStore(owner),
    path = new URL(request.url).pathname.replace(/^\/api\/v1(?=\/|$)/, "/api"),
    method = request.method;
  const send = (data: unknown, status = 200) =>
    Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
  if (access) {
    ensure(
      access.owner === owner &&
        access.scopes.includes(requiredScope(method, path)),
      "API token does not permit this operation.",
      403,
    );
    ensure(
      !path.startsWith("/api/tokens"),
      "Manage API tokens through a signed-in browser session.",
      403,
    );
  }
  if (!access && method !== "GET") {
    ensure(
      process.env.APP_ORIGIN &&
        request.headers.get("origin") === process.env.APP_ORIGIN,
      "Cross-origin changes are not permitted.",
      403,
    );
    const token = Buffer.from(request.headers.get("x-lux-csrf") || ""),
      expected = Buffer.from(csrf(owner));
    ensure(
      token.length === expected.length && timingSafeEqual(token, expected),
      "Reload before making changes.",
      403,
    );
  }
  if (path === "/api/tokens") {
    if (method === "POST")
      return send(await createToken(store, await jsonBody(request)), 201);
    if (method === "GET")
      return send(
        (
          await store.query(
            "SELECT id,name,scopes,created_at,expires_at,revoked_at,last_used_at FROM lux_customer_tokens WHERE owner=$1 ORDER BY created_at DESC",
            [owner],
          )
        ).rows,
      );
  }
  const tokenId = path.match(/^\/api\/tokens\/([a-f0-9-]{36})$/)?.[1];
  if (tokenId && method === "DELETE") {
    const result = await store.query(
      "UPDATE lux_customer_tokens SET revoked_at=COALESCE(revoked_at,now()) WHERE owner=$1 AND id=$2 RETURNING id",
      [owner, z.string().uuid().parse(tokenId)],
    );
    ensure(result.rowCount, "API token not found.", 404);
    return send({ revoked: true });
  }
  if (path === "/api/account/openai-key") {
    if (method === "GET") return send(await openaiKeyStatus(store));
    if (method === "PUT")
      return send(await saveOpenAIKey(store, await jsonBody(request, 2048)));
    if (method === "DELETE") return send(await deleteOpenAIKey(store));
  }
  const lifecycle = await customerLifecycle(request, store, path);
  if (lifecycle) return lifecycle;
  const fixFinding = path.match(
    /^\/api\/findings\/([a-f0-9-]{36})\/verify-fix$/,
  )?.[1];
  if (fixFinding && method === "POST") {
    z.object({})
      .strict()
      .parse(await jsonBody(request));
    const finding = await store.get("finding", fixFinding);
    const source = await store.get("run", finding.runId);
    return send(await enqueue(store, source.agentId, false, finding.id), 201);
  }
  if (path === "/api" && method === "GET") return send(customerGuide);
  if (path === "/api/state" && method === "GET") {
    const [projects, agents, runs, findings, usage, openaiKey] =
      await Promise.all([
        store.list("project"),
        store.list("agent"),
        store.list("run"),
        store.list("finding"),
        usageLedger(store),
        openaiKeyStatus(store),
      ]);
    return send({
      ...(!access ? { csrf: csrf(owner) } : {}),
      model: MODEL,
      keyPresent: openaiKey.configured && openaiKey.validated,
      openaiKey,
      hosted: true,
      ready: missingServices().length === 0,
      projects,
      agents,
      runs: runs.map(({ snapshot, prompts, fixCheck, ...run }) => ({
        ...run,
        projectId: snapshot.project.id,
        agentName: snapshot.agent.name,
      })),
      findings: findingResolutions(findings, runs),
      usage,
    });
  }
  if (path === "/api/projects" && method === "POST") {
    const input = hostedProject(await jsonBody(request));
    return send(await store.insert("project", input), 201);
  }
  const secretMatch = path.match(
    /^\/api\/projects\/([a-f0-9-]+)\/credentials$/,
  );
  if (secretMatch && method === "PUT") {
    const project = await store.get("project", secretMatch[1]!);
    const input = z
      .object({ name: z.string(), value: z.string().min(1).max(12000) })
      .strict()
      .parse(await jsonBody(request));
    ensure(
      [
        project.credentialEnv,
        ...project.mcps.map((c) => c.credentialEnv),
      ].includes(input.name) && input.name,
      "Credential is not configured for this project.",
    );
    await store.query(
      "INSERT INTO lux_secrets VALUES($1,$2,$3,$4) ON CONFLICT(owner,project_id,name) DO UPDATE SET value=EXCLUDED.value",
      [
        owner,
        project.id,
        input.name,
        seal(input.value, `${owner}:${project.id}:${input.name}`),
      ],
    );
    return send({ saved: true });
  }
  const agentMatch = path.match(/^\/api\/agents(?:\/([a-f0-9-]+)(\/runs)?)?$/);
  if (agentMatch) {
    const id = agentMatch[1];
    if (id && agentMatch[2] && method === "POST")
      return send(await enqueue(store, id), 201);
    if (
      (!id && method === "POST") ||
      (id && !agentMatch[2] && method === "PUT")
    ) {
      const input = agentSchema.parse(await jsonBody(request));
      requireSchedulePermission(access, input);
      return store.transaction(async () => {
        const project = await store.get("project", input.projectId);
        await validateTestAgent(store, input);
        ensure(
          input.mcpTools.every((t) =>
            project.mcps.some((c) =>
              c.tools.some((tool) => `${c.name}/${tool}` === t),
            ),
          ),
          "Select configured MCP tools.",
        );
        if (id) {
          requireSchedulePermission(access, await store.get("agent", id));
          ensure(
            !(await store.active()).some((r) => r.agentId === id),
            "Stop the current run before editing.",
            409,
          );
        }
        const data = {
          ...input,
          scheduleDisabledReason: undefined,
          nextRunAt: input.intervalMinutes
            ? Date.now() + input.intervalMinutes * 60000
            : undefined,
        };
        return send(
          id
            ? await store.update("agent", id, data)
            : await store.insert("agent", data),
          id ? 200 : 201,
        );
      });
    }
  }
  const findingMatch = path.match(
    /^\/api\/findings\/([a-f0-9-]+)\/(attachments|report)$/,
  );
  if (findingMatch) {
    if (method === "PUT" && findingMatch[2] === "attachments")
      return send(
        await saveAttachments(store, findingMatch[1]!, await jsonBody(request)),
      );
    if (method === "GET" && findingMatch[2] === "report")
      return Response.json(await findingReport(store, findingMatch[1]!), {
        headers: {
          "Cache-Control": "no-store",
          "Content-Disposition": `attachment; filename="finding-${findingMatch[1]}.json"`,
        },
      });
  }
  const screenshotMatch = path.match(
    /^\/api\/evidence\/([a-f0-9-]+)\/screenshot$/,
  );
  if (screenshotMatch && method === "GET")
    return new Response(
      new Uint8Array(
        evidenceScreenshot(await store.get("evidence", screenshotMatch[1]!)),
      ),
      {
        headers: { "Content-Type": "image/jpeg", "Cache-Control": "no-store" },
      },
    );
  const evidenceMatch = path.match(/^\/api\/evidence\/([a-f0-9-]+)$/);
  if (evidenceMatch && method === "GET")
    return send(await store.get("evidence", evidenceMatch[1]!));
  const runMatch = path.match(
    /^\/api\/runs\/([a-f0-9-]+)(?:\/(control|export))?$/,
  );
  if (runMatch) {
    const id = runMatch[1]!,
      run = await store.get("run", id);
    if (runMatch[2] === "control" && method === "POST") {
      const data = z
        .object({
          command: z.enum(["pause", "resume", "stop", "message", "close"]),
          message: z.string().max(10000).optional(),
        })
        .strict()
        .parse(await jsonBody(request));
      return send(await command(store, id, data.command, data.message));
    }
    if (method === "GET") {
      const [events, evidence, findings, coverage, resources] =
        await Promise.all([
          store.forRun("event", id),
          store.forRun("evidence", id, false),
          store.forRun("finding", id),
          store.forRun("coverage", id),
          store.forRun("resource", id),
        ]);
      const worker =
        (
          await store.query(
            "SELECT state,error,expires_at,heartbeat_at FROM lux_jobs WHERE owner=$1 AND run_id=$2",
            [owner, id],
          )
        ).rows[0] || null;
      const sessionsStarted = (
        await store.query(
          "SELECT count(*)::int AS count FROM lux_sessions WHERE owner=$1 AND run_id=$2",
          [owner, id],
        )
      ).rows[0]!.count as number;
      if (runMatch[2] === "export") {
        const resolvedFindings = findingResolutions(
          findings,
          await store.list("run"),
        );
        async function* parts() {
          yield JSON.stringify({
            run,
            events,
            findings: resolvedFindings,
            coverage,
            resources,
            worker,
            sessionsStarted,
          }).slice(0, -1) + ',"evidence":[';
          for (let i = 0; i < evidence.length; i += 20) {
            const chunk = await Promise.all(
              evidence.slice(i, i + 20).map((e) => store.get("evidence", e.id)),
            );
            yield (i ? "," : "") +
              chunk.map((e) => JSON.stringify(e)).join(",");
          }
          yield "]}";
        }
        const iterator = parts(),
          encoder = new TextEncoder();
        return new Response(
          new ReadableStream({
            async pull(controller) {
              try {
                const item = await iterator.next();
                if (item.done) controller.close();
                else controller.enqueue(encoder.encode(item.value));
              } catch (error) {
                controller.error(error);
              }
            },
            async cancel() {
              await iterator.return();
            },
          }),
          {
            headers: {
              "Content-Type": "application/json",
              "Cache-Control": "no-store",
              "Content-Disposition": `attachment; filename="lux-${id}.json"`,
            },
          },
        );
      }
      const response = send({
        worker,
        sessionsStarted,
        run,
        events,
        evidence: evidence.map(evidenceSummary),
        findings: findingResolutions(findings, await store.list("run")),
        coverage,
        resources,
      });
      return response;
    }
  }
  throw new UserError("Route not found.", 404);
}
