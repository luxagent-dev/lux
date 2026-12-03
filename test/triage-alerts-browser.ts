// Ways these features can fail, written before the implementation:
// Notes: a read-only or foreign token edits a note; other queue changes drop it;
//   clearing leaves stale text; oversized notes are stored; edits leave no
//   activity; the finding page, inbox card or issue drafts omit it.
// Not a bug: closing as invalid never reaches agents' known findings; a manual
//   duplicate close is treated as intended behavior; reopening keeps a stale
//   decision; a reason is optional.
// CSV export: spreadsheet formulas run (= + - @ tab CR prefixes); quotes,
//   commas or newlines split rows; filters are ignored and snoozed or closed
//   findings leak; another account's findings appear; a token without read
//   scope exports; exports are unbounded.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { chromium } from "playwright";
import { findingFeatureFixture } from "./finding-feature-fixture.ts";
import { checkPage } from "./ui-audit.ts";
import {
  reviewBoxlessControlContrast,
  reviewUnmeasuredContrast,
} from "./ui-contrast.ts";
import { readKnownFindings } from "../src/finding-history.ts";
import policy from "../ui-policy.json" with { type: "json" };

const app = await findingFeatureFixture(),
  browser = await chromium.launch();
const output = "test-results/triage-alerts";
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
const checks: string[] = [];
const [finding, second] = app.findings as [
  (typeof app.findings)[0],
  (typeof app.findings)[0],
];
const request = (
  method: string,
  path: string,
  data?: unknown,
  token = "write",
) =>
  fetch(app.origin + "/api/v1" + path, {
    method,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
const queue = (id: string, data: unknown, token = "write") =>
  request("PUT", `/findings/${id}/queue`, data, token);

try {
  // Notes through the agent API.
  assert.equal((await queue(finding.id, { note: "x" }, "read")).status, 403);
  assert.equal((await queue(finding.id, { note: "x" }, "other")).status, 404);
  assert.equal(
    (await queue(finding.id, { note: "x".repeat(4001) })).status,
    400,
  );
  assert.equal(
    (await queue(finding.id, { note: "Known since the 3.2 release." })).status,
    200,
  );
  await queue(finding.id, { priority: "high" });
  assert.equal(
    (await app.store.get("finding", finding.id)).note,
    "Known since the 3.2 release.",
  );
  await queue(finding.id, { note: "  " });
  assert.equal((await app.store.get("finding", finding.id)).note, undefined);
  await queue(finding.id, {
    note: "Only on saved addresses outside the US. Fix planned with the address form rewrite.",
  });
  const activity = await (
    await request("GET", `/findings/${finding.id}/activity`)
  ).json();
  assert.equal(
    activity.filter((event: { kind: string }) => event.kind === "note").length,
    3,
  );
  const issue = await (
    await request("GET", `/findings/${finding.id}/github-issue`)
  ).json();
  assert.match(issue.body, /### Team note\n\nOnly on saved addresses/);
  checks.push(
    "Notes: scopes, foreign account, size limit, survives other changes, clears, activity, GitHub draft.",
  );

  // Not a bug.
  assert.equal(
    (await queue(second.id, { state: "invalid" })).status,
    400,
    "a reason is required",
  );
  await queue(second.id, {
    state: "duplicate",
    reason: "Same as the discount bug.",
  });
  assert.equal(
    (await app.store.get("finding", second.id)).notABugReason,
    undefined,
  );
  await queue(second.id, { state: "triage", reason: "Different cause." });
  await queue(second.id, {
    state: "invalid",
    reason: "Saved addresses are cleared on purpose after 90 days.",
  });
  const known = await readKnownFindings(app.store, finding.runId, {});
  const decision = known.findings.find((item) => item.id === second.id);
  assert.equal(
    decision?.notABug,
    "Saved addresses are cleared on purpose after 90 days.",
  );
  assert.equal(
    known.findings.find((item) => item.id === finding.id)?.notABug,
    undefined,
  );
  await queue(second.id, { state: "triage", reason: "Retest" });
  assert.equal(
    (await app.store.get("finding", second.id)).notABugReason,
    undefined,
  );
  await queue(second.id, {
    state: "invalid",
    reason: "Saved addresses are cleared on purpose after 90 days.",
  });
  checks.push(
    "Not a bug: reason required, duplicate close excluded, agents see the reason in known findings, reopen clears it.",
  );

  // CSV export.
  await queue(finding.id, {
    note: '=HYPERLINK("https://evil.example","Click")\n+1, "quoted"',
  });
  assert.equal(
    (await request("POST", "/findings/export", {}, "other")).status,
    200,
  );
  assert.equal(
    (await (await request("POST", "/findings/export", {}, "other")).text())
      .trim()
      .split("\n").length,
    1,
    "another account exports only its header",
  );
  const exported = await request("POST", "/findings/export", {});
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get("content-type") || "", /^text\/csv/);
  assert.match(
    exported.headers.get("content-disposition") || "",
    /attachment; filename="lux-findings-\d{4}-\d{2}-\d{2}\.csv"/,
  );
  const csv = await exported.text();
  assert.equal(
    csv.split("\r\n")[0],
    "Finding ID,Title,Project,Severity,Status,State,Priority,Assignee,Surface,Expected,Actual,Steps,Impact,Suggested fix,Note,Not a bug,Observations,Created,Link",
  );
  assert(csv.includes(finding.id));
  assert(!csv.includes(second.id), "closed findings stay out by default");
  assert(
    csv.includes(
      `"'=HYPERLINK(""https://evil.example"",""Click"")\n+1, ""quoted"""`,
    ),
    "formula neutralized and quotes escaped",
  );
  const all = await (
    await request("POST", "/findings/export", {
      includeClosed: true,
      snooze: "all",
    })
  ).text();
  assert(all.includes(second.id));
  assert(all.includes("Saved addresses are cleared on purpose"));
  await queue(finding.id, {
    note: "Only on saved addresses outside the US. Fix planned with the address form rewrite.",
  });
  checks.push(
    "CSV: content type and filename, filters, closed findings, account isolation, formula neutralization, quote and newline escaping.",
  );

  // The browser journey, recorded once for review.
  const journey = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    colorScheme: "dark",
    recordVideo: { dir: `${output}/video`, size: { width: 1440, height: 900 } },
  });
  const page = await journey.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const pause = (ms = 900) => page.waitForTimeout(ms);
  const shot = (name: string) =>
    page.screenshot({ path: `${output}/journey-${name}.png` });
  await page.goto(app.origin + `/#finding/${finding.id}`);
  await page.getByText("Only on saved addresses outside the US.").waitFor();
  await pause();
  // Edit the note.
  await page.getByRole("button", { name: "Edit note", exact: true }).click();
  const noteField = page.getByLabel("Note", { exact: true });
  await noteField.fill(
    "Only on saved addresses outside the US. Fix planned with the address form rewrite, owned by checkout.",
  );
  await pause(500);
  await shot("1-note-dialog");
  await page.getByRole("button", { name: "Save note", exact: true }).click();
  await page.getByText("owned by checkout.").waitFor();
  await pause();
  await shot("2-note-saved");
  // Mark the second finding as not a bug from its page.
  await queue(second.id, { state: "triage", reason: "Demo" });
  await page.goto(app.origin + `/#finding/${second.id}`);
  await page
    .getByRole("button", { name: "More finding actions", exact: true })
    .click();
  await pause(500);
  await page.getByRole("button", { name: "Not a bug", exact: true }).click();
  await page
    .getByLabel("Why is this expected?", { exact: true })
    .fill("Saved addresses are cleared on purpose after 90 days.");
  await pause(500);
  await shot("3-not-a-bug-dialog");
  await page
    .getByRole("button", { name: "Mark not a bug", exact: true })
    .click();
  await page
    .getByText(
      "Not a bug: Saved addresses are cleared on purpose after 90 days.",
    )
    .waitFor();
  await pause();
  await shot("4-not-a-bug-saved");
  // Inbox with the note and CSV export.
  await page.goto(app.origin + "/#findings");
  await page.locator(`[data-finding-id="${finding.id}"]`).waitFor();
  await pause();
  await shot("5-inbox-note");
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export CSV", exact: true }).click();
  const download = await downloadPromise;
  assert.match(download.suggestedFilename(), /^lux-findings-.*\.csv$/);
  const downloaded = await readFile((await download.path())!, "utf8");
  assert(downloaded.includes(finding.id));
  await writeFile(`${output}/exported-findings.csv`, downloaded);
  await pause();
  await page.keyboard.press("Escape");
  await pause(500);
  await journey.close();
  assert.deepEqual(errors, []);
  const video = await page.video()!.path();
  execFileSync("ffmpeg", [
    "-y",
    "-loglevel",
    "error",
    "-i",
    video,
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    `${output}/journey.mp4`,
  ]);
  checks.push(
    "Browser journey: edit note, not a bug, inbox note, CSV download.",
  );

  // Visual policy at both widths and themes for the changed states.
  for (const width of [1440, 390])
    for (const theme of ["dark", "light"] as const) {
      const view = await browser.newPage({
        viewport: { width, height: 960 },
        colorScheme: theme,
        reducedMotion: "reduce",
        hasTouch: width === 390,
      });
      await view.addInitScript(
        (mode) =>
          window.addEventListener("DOMContentLoaded", () => {
            document.documentElement.dataset.mode = mode;
            document.documentElement.style.colorScheme = mode;
          }),
        theme,
      );
      const audit = async (state: string) => {
        const report = await checkPage(view, policy);
        const controls = await reviewBoxlessControlContrast(
            view,
            report.findings,
          ),
          measured = new Set(controls.map((p) => p.selector));
        const contrastProof = [
          ...controls,
          ...(await reviewUnmeasuredContrast(
            view,
            report.findings.filter((f) => !measured.has(f.selector)),
          )),
        ];
        for (const item of contrastProof) measured.add(item.selector);
        await writeFile(
          `${output}/${width}-${theme}-${state}.json`,
          JSON.stringify({ ...report, contrastProof }, null, 2),
        );
        assert.deepEqual(
          report.findings.filter((f) => !measured.has(f.selector)),
          [],
          `${width} ${theme} ${state}`,
        );
        await view.screenshot({
          path: `${output}/${width}-${theme}-${state}.png`,
          fullPage: true,
        });
      };
      await view.goto(app.origin + `/#finding/${finding.id}`);
      await view.getByText("owned by checkout.").waitFor();
      await audit("finding-note");
      await view.goto(app.origin + `/#finding/${second.id}`);
      await view.getByText(/^Not a bug: /).waitFor();
      await audit("not-a-bug");
      await view.goto(app.origin + "/#findings");
      await view
        .getByRole("button", { name: "Export CSV", exact: true })
        .waitFor();
      await audit("inbox");
      await view.close();
      checks.push(`${width}px ${theme}: UI policy on note, not a bug, inbox.`);
    }

  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        command:
          "LC_ALL=en_US.UTF-8 TMPDIR=/tmp node --import ./test/offline-openai.ts test/triage-alerts-browser.ts",
        source:
          "Browser and REST -> production handlers -> PostgreSQL. Synthetic findings; nothing leaves the machine.",
        checks,
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  await app.close();
}
