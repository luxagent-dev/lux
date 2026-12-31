// Preloaded only by the admin overview browser test. Production has no switch.
// Answers Lux's fixed Axiom queries with deterministic data shaped like the
// production Vercel drain and lux-synthetics dataset. Every value depends only
// on the bucket time, so refreshes extend the same history as time passes.
// LUX_TEST_AXIOM_STATE names a JSON file: {"mode":"healthy"|"failing"|"silent"}.
import { readFileSync } from "node:fs";

const originalFetch = globalThis.fetch;
const noise = (seed: number) => {
  const value = Math.sin(seed * 12.9898 + 78.233) * 43758.5453;
  return value - Math.floor(value);
};
function mode() {
  try {
    return JSON.parse(readFileSync(process.env.LUX_TEST_AXIOM_STATE!, "utf8"))
      .mode as "healthy" | "failing" | "silent";
  } catch {
    return "healthy";
  }
}
function table(rows: Record<string, unknown>[]) {
  const names = rows.length ? Object.keys(rows[0]!) : ["_time"];
  return Response.json({
    status: { isPartial: false },
    tables: [
      {
        fields: names.map((name) => ({ name })),
        columns: names.map((name) => rows.map((row) => row[name] ?? null)),
      },
    ],
  });
}
const FAILING_MS = 6 * 60000;

globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (!url.hostname.endsWith(".axiom.co") || url.pathname !== "/v1/query/_apl")
    return originalFetch(input, init);
  if (request.headers.get("authorization") !== "Bearer local-query-only")
    return new Response("Forbidden", { status: 403 });
  const body = (await request.json()) as {
    apl: string;
    startTime: string;
    endTime: string;
  };
  // Axiom refuses a where clause that ORs a _time comparison with another
  // condition (checked against the live query API on 2026-12-21).
  const timeOr = body.apl
    .split("|")
    .find(
      (part) =>
        /^\s*where\b/.test(part) &&
        /\bor\b/.test(part) &&
        /\b_time\s*[<>=]/.test(part),
    );
  if (timeOr)
    return Response.json(
      {
        code: 400,
        message:
          "the requested time interval is impossible: 'or' of time ranges is currently unsupported",
      },
      { status: 400 },
    );
  const start = Date.parse(body.startTime);
  const end = Date.parse(body.endTime);
  const now = Date.now();
  const failing = mode() === "failing";
  const seconds = Number(/bin\(_time, (\d+)s\)/.exec(body.apl)?.[1] || 60);
  const bucket = seconds * 1000;
  const times: number[] = [];
  for (
    let time = Math.floor(start / bucket) * bucket;
    time < end;
    time += bucket
  )
    if (time <= now) times.push(time);
  // The newest bucket is still filling.
  const filled = (time: number) => Math.min(1, (now - time) / bucket);

  if (body.apl.includes("people = countif")) {
    return table(
      times.map((time) => {
        const minutes = (seconds / 60) * filled(time);
        const k = time / 60000;
        const wave = 1 + 0.5 * Math.sin(k / 11) + 0.3 * Math.sin(k / 3.7);
        const people = Math.round(
          minutes * 2.4 * wave * (0.55 + noise(time / bucket)),
        );
        const recent = failing && now - time < FAILING_MS;
        return {
          _time: new Date(time).toISOString(),
          people,
          automated: Math.round(minutes * 7.6),
          clientErrors:
            noise(time / bucket + 7) > 0.8
              ? 1 +
                Math.floor(
                  noise(time / bucket + 9) * 2 * Math.sqrt(seconds / 60),
                )
              : 0,
          serverErrors: recent ? Math.max(1, Math.round(minutes * 1.5)) : 0,
          p50: people ? 48 + 26 * noise(time / bucket + 3) : null,
          p95: people
            ? (recent ? 1900 : 0) +
              150 +
              140 * wave * noise(time / bucket + 5) +
              (noise(time / bucket + 11) > 0.93 ? 620 : 0)
            : null,
        };
      }),
    );
  }

  if (body.apl.includes("count = count(), last = max(_time)")) {
    const groups: [string, "error" | "warning", number][] = [
      ["[GET] /mcp status=401", "warning", 0.5],
      ["http.request POST 400", "warning", 0.35],
      ["[GET] /api/v1/projects/{id} status=404", "warning", 0.25],
      ["Hosted agent reconciliation needs another attempt.", "error", 0.12],
      [
        '[kumo] Unknown variant "secondary". Expected one of: none, success, warning, error, neutral. Falling back to "none".',
        "warning",
        0.08,
      ],
    ];
    if (failing) groups.unshift(["[GET] /api/health status=500", "error", 1]);
    const rows: Record<string, unknown>[] = [];
    groups.forEach(([text, severity, rate], group) => {
      for (const time of times) {
        const recent = text.includes("status=500")
          ? now - time < FAILING_MS
          : true;
        const value = recent
          ? Math.round(
              (seconds / 60) *
                rate *
                (0.4 + 1.4 * noise(time / bucket + group)),
            )
          : 0;
        if (!value) continue;
        rows.push({
          _time: new Date(time).toISOString(),
          text,
          severity,
          count: value,
          last: new Date(
            Math.min(now - 1000 * (group * 37 + 4), time + bucket - 1000),
          ).toISOString(),
        });
      }
    });
    return table(rows);
  }

  // One check a minute and one report every 30 minutes, each in its own lane.
  // The full check runs every 6 hours here, and waits in between. "silent"
  // stops it an hour ago.
  const fullMs = 6 * 3600000;
  const checks = (from: number) => {
    const results: Record<string, unknown>[] = [];
    for (
      let time = Math.ceil(from / 60000) * 60000;
      time <= now;
      time += 60000
    ) {
      const failed = failing && now - time < FAILING_MS;
      results.push({
        _time: new Date(time + 1200).toISOString(),
        tier: "quick",
        passed: !failed,
        failed: failed ? "health" : "",
        reason: failed ? "health: GET /api/health returned 500" : "",
        durationMs: 900 + Math.round(400 * noise(time)),
      });
      const waiting = time % fullMs !== 0;
      if (
        time % 1800000 === 0 &&
        !(mode() === "silent" && now - time < 3600000)
      )
        results.push({
          _time: new Date(time + 41000).toISOString(),
          tier: "full",
          passed: true,
          failed: "",
          reason: waiting
            ? `Waiting: no new deployment since the last full check at ${new Date(Math.floor(time / fullMs) * fullMs).toISOString()}.`
            : "",
          durationMs: 38000 + Math.round(9000 * noise(time + 1)),
        });
    }
    return results;
  };

  if (body.apl.includes("passed = countif(passed == true)")) {
    const rows: Record<string, unknown>[] = [];
    for (const check of checks(start)) {
      if (String(check.reason).startsWith("Waiting:")) continue;
      const time =
        Math.floor(Date.parse(String(check._time)) / bucket) * bucket;
      let row = rows.find(
        (item) =>
          item._time === new Date(time).toISOString() &&
          item.tier === check.tier,
      );
      if (!row) {
        row = {
          _time: new Date(time).toISOString(),
          tier: check.tier,
          passed: 0,
          failed: 0,
        };
        rows.push(row);
      }
      if (check.passed) (row.passed as number)++;
      else (row.failed as number)++;
    }
    return table(rows);
  }

  if (body.apl.includes("project _time, tier, passed")) {
    return table(
      checks(start)
        .filter(
          (check) =>
            check.passed === false ||
            Date.parse(String(check._time)) > now - 40 * 60000,
        )
        .reverse()
        .slice(0, 80),
    );
  }

  if (body.apl.includes('tier == "usage"'))
    return table([
      {
        _time: new Date(now - 20 * 60000).toISOString(),
        passed: !failing,
        reason: failing ? "database compute: over budget" : "",
        hoursPerDay: failing ? 6 : 0.8,
        budgetHoursPerDay: 4,
        periodHours: 12.4,
        periodStart: "2026-12-01T00:00:00.000Z",
        periodEnd: "2027-01-01T00:00:00.000Z",
        meteredAt: new Date(now - 45 * 60000).toISOString(),
      },
    ]);

  // Log search from the logs page.
  const text = /contains "([^"]*)"/.exec(body.apl)?.[1] || "";
  return table(
    [0, 1, 2].map((index) => ({
      _time: new Date(now - (index + 1) * 47000).toISOString(),
      level: "warning",
      message: `${text || "Log event"} (fixture ${index + 1})`,
      service: "lux-control",
    })),
  );
};
