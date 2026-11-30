import { openManualAgentEditor } from "./agent-actions.ts";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { projectSchema } from "../src/domain.ts";
import { checkPage } from "./ui-audit.ts";

const directory = await mkdtemp(join(tmpdir(), "lux-files-ui-"));
const app = await createLux({ directory, worker: false, port: 0 });
const project = app.store.insert(
  "project",
  projectSchema.parse({ origin: "https://example.test" }),
);
const browser = await chromium.launch();
const output = "test-results/project-files";
const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
const csv = Buffer.from("name\nAlice\nBob\n");
await mkdir(output, { recursive: true });
try {
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      const page = await browser.newPage({
        viewport: { width, height: 960 },
        colorScheme,
      });
      let upload:
        | { fileId: string; name: string; contentBase64: string }
        | undefined;
      let failed = false;
      let releaseFirstUpload!: () => void;
      const firstUploadGate = new Promise<void>((resolve) => {
        releaseFirstUpload = resolve;
      });
      const initial = {
        id: randomUUID(),
        name: "old.csv",
        size: 0,
        sha256: createHash("sha256").update("").digest("hex"),
      };
      const files: {
        id: string;
        name: string;
        size: number;
        sha256: string;
      }[] = [initial];
      await page.route("**/api/state*", async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          response,
          json: { ...(await response.json()), hosted: true },
        });
      });
      await page.route(`**/api/projects/${project.id}/files`, async (route) => {
        const method = route.request().method();
        if (method === "GET") return route.fulfill({ json: files });
        const data = route.request().postDataJSON();
        assert(data);
        if (method === "DELETE") {
          files.splice(
            files.findIndex((file) => file.id === data.fileId),
            1,
          );
          return route.fulfill({ json: { removed: true } });
        }
        if (!failed) {
          failed = true;
          upload = data;
          await firstUploadGate;
          return route.fulfill({
            status: 503,
            json: { error: "Upload interrupted." },
          });
        }
        assert.deepEqual(
          data,
          upload,
          "Retry must preserve the upload ID and bytes",
        );
        assert(data);
        assert.deepEqual(Buffer.from(data.contentBase64, "base64"), csv);
        const metadata = {
          id: data.fileId,
          name: data.name,
          size: csv.length,
          sha256: createHash("sha256").update(csv).digest("hex"),
        };
        files.push(metadata);
        return route.fulfill({ json: metadata });
      });
      await page.route("**/api/files/*", (route) =>
        route.fulfill({
          json: { ...files.at(-1), contentBase64: csv.toString("base64") },
        }),
      );
      await page.goto(app.origin + "/#agents");
      await openManualAgentEditor(page);
      const task = page.locator("#editor").getByLabel("What should Lux test?");
      await task.fill("Import both customers and export their rows.");
      await page
        .getByRole("checkbox", { name: "old.csv", exact: true })
        .waitFor();
      const uploadRequest = page.waitForRequest(
        (request) =>
          request.method() === "PUT" && request.url().endsWith("/files"),
      );
      await page.getByLabel("Upload file (1 MiB maximum)").setInputFiles({
        name: "customers.csv",
        mimeType: "text/csv",
        buffer: csv,
      });
      await uploadRequest;
      assert(await page.locator("#save-editor").isDisabled());
      assert(await page.locator("#save-run-editor").isDisabled());
      releaseFirstUpload();
      await page
        .getByRole("button", { name: "Retry upload", exact: true })
        .waitFor();
      const interruptedAudit = await checkPage(page, policy);
      await writeFile(
        `${output}/interrupted-${width}-${colorScheme}.json`,
        JSON.stringify(interruptedAudit, null, 2),
      );
      assert.equal(
        interruptedAudit.findings.length,
        0,
        JSON.stringify(interruptedAudit.findings),
      );
      await page
        .getByRole("button", { name: "Retry upload", exact: true })
        .click();
      const selected = page.getByRole("checkbox", {
        name: "customers.csv",
        exact: true,
      });
      await selected.waitFor();
      assert(await selected.isChecked());
      await selected.focus();
      await selected.press("Space");
      assert(!(await selected.isChecked()));
      await selected.press("Space");
      assert(await selected.isChecked());
      assert.equal(
        await task.inputValue(),
        "Import both customers and export their rows.",
      );
      const download = page.waitForEvent("download");
      await page
        .getByRole("button", { name: "Download customers.csv", exact: true })
        .click();
      const downloaded = await download;
      assert.equal(downloaded.suggestedFilename(), "customers.csv");
      assert.deepEqual(await readFile((await downloaded.path())!), csv);
      await page
        .getByRole("button", { name: "Remove old.csv", exact: true })
        .click();
      await page
        .getByRole("checkbox", { name: "old.csv", exact: true })
        .waitFor({ state: "hidden" });
      await page
        .getByRole("button", { name: "More options", exact: true })
        .click();
      await page.getByLabel("Agent name").fill(`Files ${width} ${colorScheme}`);
      const audit = await checkPage(page, policy);
      await writeFile(
        `${output}/audit-${width}-${colorScheme}.json`,
        JSON.stringify(audit, null, 2),
      );
      assert.equal(audit.findings.length, 0, JSON.stringify(audit.findings));
      await page.screenshot({
        path: `${output}/editor-${width}-${colorScheme}.png`,
      });
      await page.locator("#save-editor").click();
      await page.locator("#editor").waitFor({ state: "hidden" });
      assert.deepEqual(
        app.store
          .list("agent")
          .find((agent) => agent.name === `Files ${width} ${colorScheme}`)!
          .inputFiles,
        [upload!.fileId],
      );
      await page.unrouteAll({ behavior: "wait" });
      await page.close();
    }
  await writeFile(
    `${output}/browser.json`,
    JSON.stringify(
      {
        passed: true,
        viewports: [390, 1440],
        themes: ["dark"],
        preferredColorSchemes: ["light", "dark"],
        uploadRetrySameId: true,
        selectedFilesSaved: true,
        downloadedBytesMatch: true,
        draftPreserved: true,
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
}
