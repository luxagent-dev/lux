import { log } from "./operational-logs.ts";

export interface OperationalHeartbeat {
  status: "healthy" | "degraded";
  reconciliation: {
    lastStartedAt: string | null;
    lastCompletedAt: string | null;
    failures: number;
  };
  backlogs: {
    recovery?: { action: string; command: string };
    stage: string;
    pending: number;
    overdue: number;
    oldestAgeSeconds: number;
    samples: {
      id?: string;
      runId?: string;
      attemptId?: string;
      lastSuccessAt?: string;
      failures: number;
    }[];
  }[];
}

async function pingMonitor(endpoint: string | undefined, body?: string) {
  if (!endpoint) return "disabled" as const;
  try {
    const url = new URL(endpoint);
    const local =
      url.protocol === "http:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if ((url.protocol !== "https:" && !local) || url.username || url.password)
      return "invalid" as const;
    const response = await fetch(url, {
      method: body === undefined ? "GET" : "POST",
      ...(body === undefined
        ? {}
        : { body, headers: { "Content-Type": "application/json" } }),
      signal: AbortSignal.timeout(1500),
      redirect: "error",
    });
    // Healthchecks can return HTTP 200 for an unknown or rate-limited check.
    // Its actual success acknowledgement is the exact body "OK".
    if (
      response.ok &&
      (url.hostname === "hc-ping.com" ||
        response.headers.has("Ping-Body-Limit"))
    ) {
      const reader = response.body?.getReader();
      let text = "";
      try {
        while (reader && text.length < 256) {
          const chunk = await reader.read();
          if (chunk.done) break;
          text += new TextDecoder()
            .decode(chunk.value)
            .slice(0, 256 - text.length);
        }
      } finally {
        await reader?.cancel();
      }
      if (text.trim() === "OK") return "sent" as const;
      throw new Error("The monitor did not accept the message.");
    }
    await response.body?.cancel();
    if (response.ok) return "sent" as const;
    throw new Error(`The monitor returned HTTP ${response.status}.`);
  } catch (error) {
    // The monitor's address is secret, so it is never part of this line.
    log.warn("The outside monitor could not be reached", error);
    return "failed" as const;
  }
}

// Reports which external monitors are set up, without their URLs.
export function monitoringSetup(
  env: Record<string, string | undefined> = process.env,
) {
  return {
    heartbeat: env.LUX_CRON_HEARTBEAT_URL ? "configured" : "missing",
    failureAlerts: env.LUX_CRON_FAILURE_URL ? "configured" : "missing",
    logSearch: env.AXIOM_QUERY_TOKEN ? "configured" : "missing",
  } as const;
}

// Everything depends on the minute cron, and only the external monitor can
// notice that it stopped. In production a missing monitor is an error.
export function heartbeatProblem(
  result: Awaited<ReturnType<typeof reportOperationalHeartbeat>>,
  env: Record<string, string | undefined> = process.env,
) {
  if (result === "failed" || result === "invalid")
    return "Operational heartbeat could not be delivered.";
  if (result === "disabled" && env.VERCEL_ENV === "production")
    return "The cron heartbeat monitor is not set up, so a stopped cron would go unnoticed. Set LUX_CRON_HEARTBEAT_URL.";
  return undefined;
}

export function reportOperationalHeartbeat(
  report: OperationalHeartbeat,
  endpoints: { success?: string; failure?: string } = {
    success: process.env.LUX_CRON_HEARTBEAT_URL,
    failure: process.env.LUX_CRON_FAILURE_URL,
  },
) {
  if (!endpoints.success && !endpoints.failure)
    return Promise.resolve("disabled" as const);
  if (!endpoints.success) return Promise.resolve("invalid" as const);
  if (report.status === "healthy") return pingMonitor(endpoints.success);
  // The external monitor detects a missing cron independently. Withholding
  // success also lets an existing dead-man check detect a stalled backlog.
  if (!endpoints.failure) return Promise.resolve("withheld" as const);
  const payload = {
    status: report.status,
    action: "Inspect GET /api/v1/operator/health with operator access.",
    reconciliation: {
      lastStartedAt: report.reconciliation.lastStartedAt?.slice(0, 64) || null,
      lastCompletedAt:
        report.reconciliation.lastCompletedAt?.slice(0, 64) || null,
      failures: report.reconciliation.failures,
    },
    backlogs: report.backlogs
      .filter((stage) => stage.overdue > 0)
      .slice(0, 16)
      .map((stage) => ({
        stage: stage.stage.slice(0, 64),
        ...(stage.recovery
          ? {
              recovery: {
                action: stage.recovery.action.slice(0, 500),
                command: stage.recovery.command.slice(0, 200),
              },
            }
          : {}),
        pending: stage.pending,
        overdue: stage.overdue,
        oldestAgeSeconds: stage.oldestAgeSeconds,
        samples: stage.samples.slice(0, 3).map((sample) => ({
          ...(sample.runId
            ? { runId: sample.runId.slice(0, 64) }
            : { id: sample.id?.slice(0, 200) }),
          attemptId: sample.attemptId?.slice(0, 64),
          lastSuccessAt: sample.lastSuccessAt?.slice(0, 64),
          failures: sample.failures,
        })),
      })),
  };
  let body = JSON.stringify(payload);
  for (
    let index = payload.backlogs.length - 1;
    index >= 0 && Buffer.byteLength(body) > 8192;
    index--
  ) {
    while (
      payload.backlogs[index]!.samples.length &&
      Buffer.byteLength(body) > 8192
    ) {
      payload.backlogs[index]!.samples.pop();
      body = JSON.stringify(payload);
    }
  }
  return pingMonitor(endpoints.failure, body);
}
