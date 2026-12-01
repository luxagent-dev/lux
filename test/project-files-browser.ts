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
const origin = "https://trainrot.vercel.app";
const project = app.store.insert(
  "project",
  projectSchema.parse({ name: origin, origin }),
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
      const files = [
        "customers.csv",
        "expected-results.json",
        "checkout-scenarios.txt",
        "import-invalid.csv",
        "customer-export-production-regression-november.csv",
      ].map((name) => ({
        id: randomUUID(),
        name,
        size: csv.length,
        sha256: createHash("sha256").update(csv).digest("hex"),
      }));
      let failedLoad = true;
      let releaseDelete!: () => void;
      const deletion = new Promise<void>((resolve) => {
        releaseDelete = resolve;
      });
      await page.route("**/api/state*", async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          response,
          json: { ...(await response.json()), hosted: true },
        });
      });
      await page.route(`**/api/projects/${project.id}/files`, async (route) => {
        if (route.request().method() === "GET") {
          if (failedLoad) {
            return route.fulfill({
              status: 503,
              json: { error: "Could not load files." },
            });
          }
          return route.fulfill({ json: files });
        }
        assert.equal(
          route.request().method(),
          "DELETE",
          "The editor must not upload files",
        );
        await deletion;
        const data = route.request().postDataJSON();
        files.splice(
          files.findIndex((file) => file.id === data.fileId),
          1,
        );
        return route.fulfill({ json: { removed: true } });
      });
      await page.route("**/api/files/*", (route) =>
        route.fulfill({
          json: { ...files[0], contentBase64: csv.toString("base64") },
        }),
      );
      await page.goto(app.origin + "/#agents");
      await openManualAgentEditor(page);
      assert.equal(
        await page
          .getByRole("combobox", { name: "Project", exact: true })
          .innerText(),
        origin,
      );
      assert.equal(await page.locator("#agent-file-upload").count(), 0);
      const task = page.locator("#editor").getByLabel("What should Lux test?");
      await task.fill("Import both customers and export their rows.");
      const draft = await task.inputValue();
      await page
        .getByRole("alert")
        .filter({ hasText: "Could not load files." })
        .waitFor();
      failedLoad = false;
      await page
        .getByRole("group", { name: "Files", exact: true })
        .getByRole("button", { name: "Retry", exact: true })
        .click();
      await page
        .getByRole("checkbox", { name: "customers.csv", exact: true })
        .waitFor();
      for (const file of files.slice(0, 4))
        await page
          .getByRole("checkbox", { name: file.name, exact: true })
          .check();
      assert(
        await page
          .getByRole("checkbox", { name: files[4]!.name, exact: true })
          .isDisabled(),
      );
      const selected = page.getByRole("checkbox", {
        name: "customers.csv",
        exact: true,
      });
      await selected.focus();
      await selected.press("Space");
      await selected.press("Space");
      assert(await selected.isChecked());
      const download = page.waitForEvent("download");
      await page
        .getByRole("button", { name: "Download customers.csv", exact: true })
        .click();
      const downloaded = await download;
      assert.equal(downloaded.suggestedFilename(), "customers.csv");
      assert.deepEqual(await readFile((await downloaded.path())!), csv);
      const removing = page.waitForRequest(
        (request) => request.method() === "DELETE",
      );
      await page
        .getByRole("button", { name: "Remove import-invalid.csv", exact: true })
        .click();
      await removing;
      assert(await page.locator("#save-editor").isDisabled());
      releaseDelete();
      await page
        .getByRole("checkbox", { name: "import-invalid.csv", exact: true })
        .waitFor({ state: "hidden" });
      assert(
        !(await page
          .getByRole("checkbox", { name: files.at(-1)!.name, exact: true })
          .isDisabled()),
      );
      assert.equal(await task.inputValue(), draft);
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
      const saved = app.store
        .list("agent")
        .find((agent) => agent.inputFiles?.includes(files[0]!.id))!;
      assert.deepEqual(
        [...saved.inputFiles!].sort(),
        files
          .slice(0, 3)
          .map((file) => file.id)
          .sort(),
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
        preferredColorSchemes: ["light", "dark"],
        theme: "dark",
        noUploadControl: true,
        projectLabelNotRepeated: true,
        selectedFilesSaved: true,
        downloadedBytesMatch: true,
        draftPreserved: true,
        selectionLimit: 4,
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
