// A reproduction recording uses real Chromium and a real local target. It can
// fail by losing the page's sign-in, by saving an empty or oversized clip, by
// leaving a password readable in the video, by never reaching the finding, or by
// going back to a desktop-size page when it starts or ends, which hides bugs
// that only phones have.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLux } from "./local-server.ts";
import { createTarget } from "./target.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { saveAutonomousFindings } from "../src/autonomous-findings.ts";
import { MAX_RECORDING_BYTES } from "../src/finding-reproduction.ts";

test("a recorded reproduction keeps the sign-in and reaches the finding", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-recording-"));
  const target = await createTarget();
  const app = await createLux({ directory, port: 0, worker: false });
  try {
    const project = app.store.insert(
      "project",
      projectSchema.parse({ origin: target.origin, allowLocal: true }),
    );
    const agent = app.store.insert(
      "agent",
      agentSchema.parse({
        mode: "vanilla",
        projectId: project.id,
        task: "Check sign-in",
        rules: [
          { path: "/login", methods: ["GET"] },
          { path: "/api/login", methods: ["POST"] },
        ],
      }),
    );
    const run = await app.runner.startRun(agent.id);
    const active = app.store.update("run", run.id, { state: "running" });
    const act = (action: string, extra: Record<string, string | number> = {}) =>
      app.runner.executor.browserAction(active, {
        identity: "repro",
        action,
        ...extra,
      });
    const opened = await act("navigate", { url: "/login" });
    const { page } = await app.runner.executor.page(active, "repro");
    await page
      .context()
      .addCookies([{ name: "session", value: "kept", url: target.origin }]);
    await assert.rejects(act("save_recording"), /start_recording/);
    const phone = { width: 390, height: 844 };
    const size = async () =>
      (await app.runner.executor.page(active, "repro")).page.evaluate(() => ({
        width: innerWidth,
        height: innerHeight,
      }));
    await act("resize", phone);
    await act("start_recording");
    assert.deepEqual(await size(), phone);
    await assert.rejects(act("start_recording"), /already in progress/);
    await act("fill", { selector: "#email", value: "sam@example.test" });
    await act("fill", { selector: "#password", value: "not-the-password" });
    await act("click", { selector: "button[type=submit]" });
    await act("wait", { selector: "#result" });
    const saved = await act("save_recording");

    const clip = Buffer.from(saved.observation.recording!.data, "base64");
    assert.equal(saved.observation.recording!.mediaType, "video/webm");
    assert(clip.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])));
    assert(clip.length > 1000 && clip.length <= MAX_RECORDING_BYTES);
    const screenshot = app.store.get(
      "evidence",
      String(saved.observation.screenshotEvidenceId),
    );
    assert(screenshot.observation.screenshot);

    // The clip fills its frame, and testing continues at the same size.
    const viewer = await (
      await app.runner.executor.page(active, "repro")
    ).page
      .context()
      .browser()!
      .newPage();
    const frame = await viewer.evaluate(async (data) => {
      const video = document.createElement("video");
      video.src = `data:video/webm;base64,${data}`;
      await new Promise((resolve, reject) => {
        video.onloadedmetadata = resolve;
        video.onerror = reject;
      });
      return { width: video.videoWidth, height: video.videoHeight };
    }, saved.observation.recording!.data);
    await viewer.close();
    assert.deepEqual(frame, phone);
    assert.deepEqual(await size(), phone);

    // The identity returns to the same page with its cookies.
    const after = await app.runner.executor.page(active, "repro");
    assert.equal(new URL(after.page.url()).pathname, "/login");
    assert.equal(
      (await after.page.context().cookies(target.origin)).find(
        (cookie) => cookie.name === "session",
      )?.value,
      "kept",
    );

    // The finding cites only the page observation; Lux adds the clip and
    // the screenshot from the same browser identity.
    const [finding] = await saveAutonomousFindings(
      app.store,
      app.store.get("run", run.id),
      JSON.stringify({
        findings: [
          {
            severity: "medium",
            title: "Sign-in error hides the reason",
            surface: target.origin + "/login",
            impact: "People can't tell why they can't sign in.",
            expected: "The page explains how to fix the sign-in.",
            actual: "The page shows only an HTTP status.",
            steps: "Open /login. Enter an email and a wrong password. Submit.",
            suggestedFix: "Show a plain error message.",
            evidence: "The status message reads Invalid credentials.",
            evidenceIds: [opened.id],
          },
        ],
        blockers: [],
      }),
      [],
    );
    assert(finding!.evidenceIds.includes(saved.id));
    assert(finding!.evidenceIds.includes(screenshot.id));

    const output = "test-results/reproduction-recording";
    await mkdir(output, { recursive: true });
    await writeFile(join(output, "reproduction.webm"), clip);
    await writeFile(
      join(output, "final-screenshot.jpg"),
      Buffer.from(screenshot.observation.screenshot.data, "base64"),
    );
  } finally {
    await app.close();
    await target.close();
    await rm(directory, { recursive: true, force: true });
  }
});
