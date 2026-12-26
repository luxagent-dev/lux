import { centsText } from "../src/pricing.ts";
import { openSetting } from "./settings-page.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";
import { checkPage } from "./ui-audit.ts";
import {
  DEFAULT_MODEL,
  MODEL_IDS,
  MODELS,
  PROVIDERS,
  modelProvider,
  type ModelId,
} from "../src/models.ts";

// Visual fixture: real app and picker, hosted account responses intercepted.
// No provider requests, workers, or paid resources are started.
async function exercise(fault: string) {
  const before = process.argv.includes("--before");
  const output = "test-results/model-brand-icons";
  const directory = await mkdtemp(join(tmpdir(), "lux-model-brand-icons-"));
  const app = await createLux({ directory, port: 0, worker: false });
  const browser = await chromium.launch(
    process.platform === "darwin" ? { channel: "chrome" } : {},
  );
  const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
  const examples = [
    "gemini-4-hydrogen",
    "gpt-6.2-sol",
    "claude-sonnet-5-5",
  ] as const;
  const reports: unknown[] = [];
  const pageErrors: string[] = [];
  let uiFindingCount = 0;
  let verified = 0;
  await mkdir(output, { recursive: true });
  try {
    for (const width of [390, 1440, 320, 1024]) {
      const phone = width <= 390;
      for (const theme of ["dark", "light"] as const) {
        const context = await browser.newContext({
          viewport: { width, height: phone ? 844 : 1000 },
          colorScheme: theme,
          hasTouch: phone,
          isMobile: phone,
          deviceScaleFactor: 2,
          reducedMotion: "reduce",
        });
        const page = await context.newPage();
        await mutate(page, fault);
        page.setDefaultTimeout(10000);
        page.on("pageerror", (error) => pageErrors.push(error.message));
        let savedModel: ModelId = DEFAULT_MODEL;
        await page.route("**/api/state*", async (route) => {
          const response = await route.fetch();
          await route.fulfill({
            json: {
              ...(await response.json()),
              hosted: true,
              ready: true,
              defaultModel: savedModel,
            },
          });
        });
        await page.route("**/api/account", (route) =>
          route.fulfill({
            json: {
              limits: { concurrent_runs: 2, monthly_cents: 300 },
              allowance: { concurrent_runs: 2, monthly_cents: 300 },
              usedCents: 0,
              reservedCents: 0,
              evidenceRetention: { days: 30 },
            },
          }),
        );
        await page.route("**/api/tests", (route) =>
          route.fulfill({ json: [] }),
        );
        await page.route("**/api/account/launch-defaults", async (route) => {
          assert.equal(route.request().method(), "PATCH");
          const body = route.request().postDataJSON();
          assert(MODEL_IDS.includes(body.model));
          savedModel = body.model;
          await route.fulfill({ json: { model: savedModel } });
        });
        // The minimal local-server fixture has an explicit static-file allowlist.
        // Serve the same public assets that Next serves in production.
        await page.route("**/model-providers/*", async (route) => {
          const name = new URL(route.request().url()).pathname
            .split("/")
            .at(-1)!;
          assert(
            [
              "openai-black.svg",
              "openai-white.svg",
              "claude.svg",
              "gemini.png",
            ].includes(name),
          );
          await route.fulfill({
            path: `public/model-providers/${name}`,
            contentType: name.endsWith(".svg") ? "image/svg+xml" : "image/png",
          });
        });
        const openWorkspace = async () => {
          await openSetting(page, "Workspace settings");
          await page.locator("#workspace-dialog").waitFor();
          await page
            .getByText(
              `${centsText(0)} spent and ${centsText(0)} held for active runs of your ${centsText(300)} monthly limit.`,
              { exact: true },
            )
            .waitFor();
        };
        await page.goto(app.origin);
        const navigation = page.locator(
          phone ? ".mobile-menu-bar" : ".lux-sidebar",
        );
        await navigation.waitFor();
        await page.evaluate(
          (mode) => (document.documentElement.dataset.mode = mode),
          theme,
        );
        await openWorkspace();
        const control = page.getByRole("combobox", {
          name: "Default model",
          exact: true,
        });
        const list = page.getByRole("listbox");
        const save = page.getByRole("button", {
          name: "Save default model",
          exact: true,
        });
        // The popup sits in a portal. Check the actual tab stops on both
        // sides of it, including when a keyboard is used on a phone.
        for (const [key, destination] of [
          ["Escape", control],
          ["Tab", save],
          ["Shift+Tab", control],
        ] as const) {
          await control.focus();
          await page.keyboard.press("Enter");
          await list.waitFor();
          const focused = list.getByRole("option").and(page.locator(":focus"));
          const initial = await focused.textContent();
          await page.keyboard.press("ArrowDown");
          assert.notEqual(await focused.textContent(), initial);
          await page.keyboard.press(key);
          await list.waitFor({ state: "hidden" });
          await destination.and(page.locator(":focus")).waitFor();
          if (key === "Shift+Tab") {
            await page.keyboard.press("Shift+Tab");
            await page
              .getByRole("button", { name: "Save limits", exact: true })
              .and(page.locator(":focus"))
              .waitFor();
          }
        }
        for (const model of examples) {
          const label = `${MODELS[model].name} (${PROVIDERS[modelProvider(model)]})`;
          await control.scrollIntoViewIfNeeded();
          if (phone) await control.tap();
          else {
            await control.focus();
            await page.keyboard.press("Enter");
          }
          const option = page.getByRole("option", { name: label, exact: true });
          await option.scrollIntoViewIfNeeded();
          assert.equal(
            await page.getByRole("listbox").getByRole("option").count(),
            MODEL_IDS.length,
          );
          if (!before) {
            const icons = await option.locator("img:visible").count();
            assert.equal(icons, 1);
            await option.locator("img:visible").evaluateAll(async (images) => {
              await Promise.all(
                images.map((image) => (image as HTMLImageElement).decode()),
              );
            });
          }
          {
            const name = `${before ? "before" : "after"}-${width}-${theme}-${modelProvider(model)}-menu`;
            const report = await checkPage(page, policy);
            // Resolve the reference against the accessible list itself, not
            // just a node with a matching id.
            const id = await list.getAttribute("id");
            assert(id);
            assert.equal(await control.getAttribute("aria-expanded"), "true");
            assert.equal(await control.getAttribute("aria-controls"), id);
            assert.equal(await page.locator(`[id="${id}"]`).count(), 1);
            // Only scroll the list. Scrolling the page behind it moves the
            // trigger and repositions the popup during measurement.
            const contrast = await reviewUnmeasuredContrast(
              page,
              report.findings,
              "nearest",
            );
            const measured = new Set(contrast.map((sample) => sample.selector));
            const left = await list
              .locator(".model-label > span")
              .evaluateAll((labels) =>
                labels.map((label) => label.getBoundingClientRect().left),
              );
            assert.equal(left.length, MODEL_IDS.length);
            assert.equal(new Set(left).size, 1, name);
            for (const finding of report.findings) {
              const target = page.locator(finding.selector);
              if (
                finding.rule === "text-contrast" &&
                finding.status === "unresolved"
              ) {
                assert(
                  await target.evaluate(
                    (el) => !!el.closest("[role=option] .model-label"),
                  ),
                  name,
                );
                assert(measured.has(finding.selector), name);
              } else if (
                finding.sourceRule === "aria-valid-attr-value" &&
                finding.status === "unresolved" &&
                finding.actual.includes(`aria-controls="${id}"`)
              ) {
                assert.equal(await target.and(control).count(), 1, name);
              } else if (finding.sourceRule === "aria-hidden-focus") {
                // Only empty focus guards can redirect Tab. A hidden control,
                // a guard with content or a wrong destination must still fail.
                assert(
                  await target.evaluate(
                    (el) =>
                      el.matches(
                        "span[data-base-ui-focus-guard][aria-hidden=true]:empty",
                      ) && el !== document.activeElement,
                  ),
                  name,
                );
              } else assert.fail(JSON.stringify(finding));
              verified++;
            }
            reports.push({ name, model, ...report, contrast });
            await writeFile(
              `${output}/${name}.json`,
              JSON.stringify(report, null, 2),
            );
            await page.screenshot({
              path: `${output}/${name}.png`,
              animations: "disabled",
            });
            uiFindingCount += report.findings.length;
          }
          if (phone) await option.tap();
          else {
            // Exercise the picker's existing keyboard typeahead and selection.
            await page.keyboard.type(MODELS[model].name);
            await page.keyboard.press("Enter");
          }
          await page.getByRole("listbox").waitFor({ state: "hidden" });
          assert.equal((await control.textContent())?.trim(), label);
          if (!before) {
            await control.locator("img:visible").evaluateAll(async (images) => {
              await Promise.all(
                images.map((image) => (image as HTMLImageElement).decode()),
              );
            });
            assert.equal(await control.locator("img:visible").count(), 1);
            assert.equal(
              await control.locator("img:visible").getAttribute("alt"),
              "",
            );
          }
          await save.scrollIntoViewIfNeeded();
          if (phone) await save.tap();
          else {
            await page.keyboard.press("Tab");
            await save.and(page.locator(":focus")).waitFor();
            await page.keyboard.press("Enter");
          }
          await page
            .getByText("Default model saved.", { exact: true })
            .waitFor();
          assert.equal(savedModel, model);
          const form = page.locator(".workspace-model-form");
          const edges = await form
            .locator("h3, .field-row")
            .evaluateAll((nodes) =>
              nodes.map((node) => node.getBoundingClientRect().left),
            );
          assert.equal(edges.length, 2);
          assert.equal(edges[0], edges[1]);
          await form.scrollIntoViewIfNeeded();
          // Move focus off the field without altering the app's appearance.
          await form.getByRole("heading").click();
          await page.mouse.move(0, 0);
          const name = `${before ? "before" : "after"}-${width}-${theme}-${modelProvider(model)}`;
          const report = await checkPage(page, policy);
          reports.push({ name, model, ...report });
          await writeFile(
            `${output}/${name}.json`,
            JSON.stringify(report, null, 2),
          );
          await page.screenshot({
            path: `${output}/${name}-page.png`,
            animations: "disabled",
          });
          await form.screenshot({
            path: `${output}/${name}.png`,
            animations: "disabled",
          });
          await form.locator(".field-row").screenshot({
            path: `${output}/${name}-control.png`,
            animations: "disabled",
          });
          assert.deepEqual(report.findings, [], name);
          // Saving and reopening must keep the model name and provider mark together.
          await navigation
            .getByRole("link", { name: "Findings", exact: true })
            .click();
          await form.waitFor({ state: "detached" });
          await openWorkspace();
          assert.equal((await control.textContent())?.trim(), label);
        }
        await context.close();
      }
    }
    assert.deepEqual(pageErrors, []);
    await writeFile(
      `${output}/${before ? "before" : "after"}-report.json`,
      JSON.stringify(
        {
          commit: execFileSync("git", ["rev-parse", "HEAD"], {
            encoding: "utf8",
          }).trim(),
          command: `node scripts/build-web.mjs && node test/model-brand-icons-browser.ts${before ? " --before" : ""}`,
          fixture:
            "Local app with intercepted hosted-account responses; no provider usage or workers.",
          portraitReason:
            "Matches the phone layout in the user's reference photo.",
          functionalPassed: true,
          uiPassed: uiFindingCount === verified,
          verified,
          uiFindingCount,
          pageErrors,
          reports,
        },
        null,
        2,
      ) + "\n",
    );
    console.log(
      `Provider marks: selection and save checks passed; ${reports.length} UI states checked, ${verified} of ${uiFindingCount} findings verified. Evidence in ${output}.`,
    );
    assert.equal(uiFindingCount, verified);
  } finally {
    await browser.close();
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
}
import type { Page } from "playwright";
// Each entry breaks the real page the way a product fault would.
const css: Record<string, string> = {
  lowContrastLast: `[role=option]:last-child .model-label > span{color:#777 !important;background:#888 !important}`,
  misaligned: `[role=option]:nth-child(3) .model-label{padding-left:6px}`,
  formEdge: `.workspace-model-form .field-row{margin-left:4px}`,
};
const dom: Record<string, string> = {
  covered: `const l=document.querySelector('[role=listbox]');const o=document.getElementById('mut'); if(l&&!o){const s=document.createElement('div');s.id='mut';s.style.cssText='position:fixed;left:0;right:0;top:35%;bottom:0;background:#123;z-index:2147483647';document.body.append(s)}else if(!l&&o)o.remove()`,
  extraStop: `const s=[...document.querySelectorAll('.workspace-model-form button[type=submit]')][0]; if(s&&!document.getElementById('mut')){const b=document.createElement('button');b.id='mut';b.type='button';b.textContent='x';s.before(b)}`,
  extraStopBefore: `const f=document.querySelector('.workspace-model-form .field-row'); if(f&&!document.getElementById('mut')){const b=document.createElement('button');b.id='mut';b.type='button';b.textContent='x';f.before(b)}`,
  wrongControls: `const c=document.querySelector('.workspace-model-form [role=combobox][aria-controls]'); if(c&&c.getAttribute('aria-controls')!=='nowhere')c.setAttribute('aria-controls','nowhere')`,
  hiddenButton: `const l=document.querySelector('[role=listbox]'); if(l&&!document.getElementById('mut')){const s=document.createElement('span');s.id='mut';s.setAttribute('aria-hidden','true');s.innerHTML='<button tabindex="0">x</button>';l.parentElement.append(s)}`,
  guardContent: `const g=document.querySelector('span[data-base-ui-focus-guard]'); if(g&&!g.firstChild)g.textContent='x'`,
};
async function mutate(page: Page, m: string) {
  if (!css[m] && !dom[m]) throw new Error("unknown mutation " + m);
  page.on("console", (c) => {
    if (c.text().startsWith("MUTATED")) console.log(c.text());
  });
  await page.addInitScript({
    content: `document.addEventListener('DOMContentLoaded',()=>{
    const style=${JSON.stringify(css[m] ?? "")};
    if(style){const e=new CSSStyleSheet();e.replaceSync(style);document.adoptedStyleSheets=[...document.adoptedStyleSheets,e];console.log('MUTATED css')}
    let said=false;
    const f=()=>{ ${dom[m] ?? ""}; if(!said&&(document.getElementById('mut')||document.querySelector('[aria-controls=nowhere]')||document.querySelector('span[data-base-ui-focus-guard]:not(:empty)'))){said=true;console.log('MUTATED dom')} };
    new MutationObserver(f).observe(document.documentElement,{subtree:true,childList:true,attributes:true});
  });`,
  });
}

const missed: string[] = [];
for (const fault of Object.keys({ ...css, ...dom })) {
  console.log("INJECT", fault);
  try {
    await exercise(fault);
    missed.push(fault);
  } catch (e) {
    console.log(
      "CAUGHT",
      fault,
      String(e).slice(0, 900),
      e instanceof Error
        ? e.stack
            ?.split("\n")
            .filter((l) => l.includes("test/"))
            .slice(0, 2)
        : "",
    );
  }
}
assert.deepEqual(missed, []);
