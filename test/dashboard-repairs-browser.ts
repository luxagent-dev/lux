// Mounts the shipped components with synthetic data. No server or database.
// Failure cases: Back reloads a run, a refresh loses what someone typed, a
// control can't be read or reached, or saving leaves the settings page.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { chromium, type Page } from "playwright";
import { repairSettingsSchema } from "../src/repair-plan.ts";
import { readable } from "./solid-contrast.ts";

const { outputFiles } = await build({
  bundle: true,
  write: false,
  outfile: "out.js",
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
  stdin: {
    resolveDir: process.cwd(),
    loader: "tsx",
    contents: `
import React from "react";
import {createRoot} from "react-dom/client";
import {runEntry} from "./web/address.ts";
import {Repairs} from "./web/repairs.tsx";
import {RunFindings} from "./web/run-findings.tsx";
import {RunLogs} from "./web/run-logs.tsx";
import {Reviews} from "./web/reviews.tsx";
import {SettingsScope} from "./web/settings-scope.tsx";
import {useUnsavedChanges} from "./web/use-unsaved-changes.ts";
import {OpenAISettingsDialog} from "./web/dialogs.tsx";
import {EditorDialog} from "./web/editor.tsx";
import {FixSettingsDialog} from "./web/fix-settings.tsx";
import {InlineId} from "./web/ui.tsx";
import {DiffLine} from "./web/diff-line.tsx";
import {CopyButton} from "./web/uiarc/copy-button/copy-button";
import {HoldToConfirm} from "./web/uiarc/hold-to-confirm/hold-to-confirm";
import {reviewLocation} from "./src/review-route.ts";
const root=createRoot(document.getElementById("root"));
const calls=window.calls=[];
const request=async(path,method="GET",body)=>{
  calls.push({path,method,body});
  const value=await window.answer(path,method,body??null,calls.length);
  if(value.status)throw Object.assign(new Error(value.error),{status:value.status});
  return value;
};
const views={
  approval(){return <Repairs projectId="shop" findingId="bug" request={request}/>},
  run(){
    const items=["1","2","3"].map(id=>({id,title:"Finding "+id,severity:"high",status:"confirmed"}));
    const [id,set]=React.useState(()=>runEntry().runFinding??"");
    React.useEffect(()=>{const back=()=>set(runEntry().runFinding??"");addEventListener("popstate",back);return()=>removeEventListener("popstate",back)},[]);
    return <RunFindings findings={items} selectedId={id} select={set}>{f=><h2>{f.title}</h2>}</RunFindings>;
  },
  logs(){
    const [revision,set]=React.useState("1");window.revise=set;
    return <RunLogs embedded runId="run" revision={revision} request={request}/>;
  },
  reviews(){
    const [location,set]=React.useState(()=>reviewLocation(window.location.pathname));
    React.useEffect(()=>{const read=()=>set(reviewLocation(window.location.pathname));addEventListener("popstate",read);return()=>removeEventListener("popstate",read)},[]);
    const [workspace,open]=React.useState("");window.openWorkspace=open;
    const send=React.useCallback((path,...rest)=>request(workspace+path,...rest),[workspace]);
    return <Reviews canDecide location={location} request={workspace?send:request}/>;
  },
  scope(){
    const [failed,set]=React.useState(0);window.fail=set;
    const projects=[{id:"shop",name:"Shop"},{id:"cat",name:"Catalog"}];
    const agents=[{id:"one",name:"Checkout",projectId:"shop"},{id:"two",name:"Orders",projectId:"shop"}];
    const read=React.useCallback(async()=>{if(failed)throw Object.assign(new Error("Refresh failed."),{status:failed});return {items:projects,nextCursor:null}},[failed]);
    const data={revision:String(failed),history:{project:true},projects,agents};
    return <SettingsScope page="triggers" request={read} state={data} detail="shop:one" render={()=><Form/>}/>;
  },
  keys(){return <InlineId.Provider value="openai-editor"><OpenAISettingsDialog model="" request={request} refresh={async()=>{}} close={()=>{window.left=true}}/></InlineId.Provider>},
  credential(){
    const [state,setState]=React.useState({hosted:true,savedCredentials:{},projects:[{id:"shop",name:"Shop",origin:"https://shop.example"},{id:"blog",name:"Blog",origin:"https://blog.example"}],agents:[],runs:[],findings:[],limits:{},permissions:["credentials"]});
    return <InlineId.Provider value="editor"><EditorDialog editor={{type:"credential"}} state={state} request={request} refresh={async()=>setState((value)=>({...value,savedCredentials:{blog:["login"]}}))} close={()=>{window.left=true}} notify={message=>{window.notice=message}} confirmChoice={async()=>true} start={async()=>{}} onCreated={()=>{}} openProviderKeys={()=>{}} openConnections={()=>{}} windowOpen={false} windows={null}/></InlineId.Provider>;
  },
  rules(){return <><label>Search settings<input/></label><InlineId.Provider value="project-fix-settings"><FixSettingsDialog projectId="shop" projectName="Shop" section="automatic-fixes" request={request} onClose={()=>{}} onSaved={()=>{}}/></InlineId.Provider></>},
  copy(){return <article><code>lux --help</code><CopyButton label="Copy command" iconOnly variant="plain" className="public-copy" value="lux --help"/></article>},
  diff(){return <><DiffLine row={{was:1,sign:"-",text:"total = 10"}} line="fix-line"/><DiffLine row={{now:1,sign:"+",text:"total = 20"}} line="fix-line"/></>},
  hold(){return <HoldToConfirm label="Hold to revoke" confirmedLabel="Revoked" duration={600} onConfirm={()=>{window.confirmed=(window.confirmed??0)+1}}/>},
};
function Form(){useUnsavedChanges(true);return <label>Limit<input defaultValue="5"/></label>}
const View=views[window.view];
root.render(<main className="app-main"><h1>Lux</h1><View/></main>);
`,
  },
});
const output = (kind: string) =>
  outputFiles.find((file) => file.path.endsWith(kind))!.text;
const [base, dialog, workspace, fixes, router, kumo] = await Promise.all(
  [
    "web/style.css",
    "web/dialog/dialog.css",
    "web/workspace.css",
    "web/fix-review.css",
    "node_modules/next/dist/client/components/app-router.js",
    createRequire(import.meta.url).resolve(
      "@cloudflare/kumo/styles/standalone",
    ),
  ].map((path) => readFile(path, "utf8")),
);
// Next's own handler decides whether Back keeps this page or loads it again.
const popstate = router!.match(
  /function handlePopState\(state\) \{[\s\S]*?\n\}/,
)?.[0];
assert(popstate);
const server = createServer((req, res) => {
  if (req.url === "/bundle.js") {
    res.setHeader("content-type", "text/javascript");
    return res.end(output(".js"));
  }
  const view = new URL(req.url!, "http://localhost").searchParams.get("view");
  // Public pages load only the shared styles.
  const css =
    view === "copy" ? base! : [kumo, base, dialog, workspace, fixes].join("\n");
  res.setHeader("content-type", "text/html");
  res.end(
    `<!doctype html><html lang="en"><head><title>Lux</title><style>${css}${output(".css")}</style></head><body><div id="root"></div><script>window.view=${JSON.stringify(view ?? "reviews")};${popstate};addEventListener("popstate",e=>handlePopState(e.state))</script><script src="/bundle.js"></script></body></html>`,
  );
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
assert(address && typeof address !== "string");
const origin = "http://127.0.0.1:" + address.port;
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
type Answer = (
  path: string,
  method: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any,
) => unknown;
const failures: string[] = [];

async function check(
  name: string,
  test: (
    page: Page,
    width: number,
    open: (path: string, answer?: Answer) => Promise<void>,
  ) => Promise<void>,
) {
  for (const width of [390, 1440]) {
    const page = await browser.newPage({
      viewport: { width, height: 844 },
      colorScheme: "dark",
      reducedMotion: "reduce",
    });
    page.setDefaultTimeout(4000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
      await test(page, width, async (path, answer) => {
        await page.exposeFunction("answer", answer ?? (() => ({})));
        await page.goto(origin + path);
        await page.getByRole("heading", { name: "Lux" }).waitFor();
      });
      assert.deepEqual(errors, []);
      console.log("ok  ", name, width);
    } catch (error) {
      failures.push(name + " " + width);
      console.log("FAIL", name, width, String(error).slice(0, 700), errors);
    } finally {
      await page.close();
    }
  }
}
await check(
  "an expired preview refreshes without replaying approval",
  async (page, _, open) => {
    let expired = false,
      attempts = 0;
    await open("/?view=approval", (_path, method, body) => {
      if (method === "GET")
        return {
          settings: repairSettingsSchema.parse({ enabled: false }),
          forkRepository: "acme/shop",
          attempts: [
            {
              id: "fix",
              state: "completed",
              createdAt: new Date().toISOString(),
              awaitingApproval: !expired,
              repair: {
                findingId: "bug",
                revision: 1,
                fork: { repositoryId: 11 },
                repository: "acme/shop",
              },
            },
          ],
        };
      if (body.action === "review")
        return {
          title: "Keep green",
          baseBranch: "main",
          repository: "acme/shop",
          files: [],
          kind: "image",
          media: {
            before: { path: "before.png", content: "" },
            after: { path: "after.png", content: "" },
          },
          approval: "signed",
          credit: { identities: {} },
        };
      assert.equal(body.approval, "signed");
      if (++attempts === 1) return { status: 502, error: "Temporary failure" };
      expired = true;
      return {
        status: 409,
        error: "This fix changed or expired. Review it again.",
      };
    });
    await page.getByRole("button", { name: "Review fix" }).click();
    const publish = page.getByRole("button", { name: "Publish as @lux-qa" });
    await publish.click();
    await page.getByText("Temporary failure").waitFor();
    await publish.click();
    await page.getByRole("button", { name: "Retry fix" }).waitFor();
    await page
      .getByText("This fix changed or expired. Review it again.")
      .waitFor();
    assert.equal(await publish.count(), 0);
    assert.equal(attempts, 2);
  },
);
await check(
  "Back moves between findings in place",
  async (page, width, open) => {
    await open("/?view=run");
    await page.evaluate(() => Reflect.set(window, "kept", true));
    const rows = page.locator(".run-finding-option");
    await rows.nth(0).click();
    if (width > 1023) await rows.nth(1).click();
    await page.goBack();
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => Reflect.get(window, "kept")), true);
    if (width > 1023)
      await page.getByRole("heading", { name: "Finding 1" }).waitFor();
    else
      await page.locator(".run-findings-workspace:not([data-open])").waitFor();
  },
);

await check(
  "Logs fill in after a run saves its first record",
  async (page, _, open) => {
    let total = 0;
    const counts = { type: {}, status: {}, method: {}, host: {}, linked: 0 };
    await open("/?view=logs", () => ({
      total,
      matched: total,
      logs: total
        ? [
            {
              id: "one",
              at: new Date(0).toISOString(),
              type: "agent",
              verb: "Opened checkout",
              findingIds: [],
            },
          ]
        : [],
      nextCursor: null,
      counts,
      timeline: null,
    }));
    await page.getByText("No records are available for this run.").waitFor();
    total = 1;
    await page.evaluate(() => Reflect.get(window, "revise")("2"));
    await page.getByText("Opened checkout").first().waitFor();
  },
);

const sha = "a".repeat(40);
const note = (body: string) => ({
  author: "maya",
  body,
  at: new Date(0).toISOString(),
  sha,
});
function reviews() {
  const state = {
    status: 0,
    closed: false,
    notes: ["First comment"],
    many: false,
  };
  const bug = (id: string) => ({
    id,
    sha,
    title: "Fix " + id,
    url: "https://github.com/owner/shop/pull/" + id,
    createdAt: new Date(Number(id) * 1000).toISOString(),
    draft: false,
    checked: true,
    checksPassed: true,
    checks: { total: 1, items: [{ name: "Unit", state: "success" }] },
    canWrite: true,
    mergeReady: true,
    author: "lux",
    branch: "fix-" + id,
    files: state.many ? 21 : 1,
    commits: 1,
    publication: { findingId: "f" + id, current: true },
    evidence: null,
  });
  const file = (n: number) => ({
    filename: `src/file-${n}.ts`,
    status: "modified",
    additions: 1,
    deletions: 0,
    patch: "@@ -1 +1,2 @@\n const a = 1;\n+const b = 2;",
  });
  const answer: Answer = (path, _method, body) => {
    if (path === "/api/deployments/github")
      return {
        configured: true,
        installations: [{ installation_id: 1, account_login: "owner" }],
        rules: [],
      };
    if (path.startsWith("/api/deployments/github/preview-checks"))
      return { checks: [] };
    if (path.startsWith("/api/deployments/github/repositories"))
      return {
        repositories: [{ id: 1, full_name: "owner/shop" }],
        hasMore: false,
      };
    if (state.status) return { status: state.status, error: "Refresh failed." };
    const feed = {
      repository: "owner/shop",
      targetBranch: "main",
      hasMore: false,
      bugs: ["1", "2", "3"].map(bug),
    };
    if (state.closed)
      return {
        ...feed,
        bugs: [],
        closed: { id: body.number + "", merged: false, findingId: "" },
      };
    if (!body.changes) return feed;
    const page = body.changes.page;
    return {
      ...feed,
      bugs: feed.bugs.map((item) => ({
        ...item,
        changes: {
          page,
          hasMore: state.many && page === 1,
          limited: false,
          files:
            page === 1
              ? Array.from({ length: state.many ? 20 : 1 }, (_, i) => file(i))
              : [file(20)],
          thread:
            page === 1
              ? { comments: state.notes.map(note), incomplete: false }
              : undefined,
          commits: page === 1 ? [] : undefined,
        },
      })),
    };
  };
  return { state, answer };
}
await check(
  "Another workspace never shows the last one's fixes",
  async (page, _, open) => {
    const { answer } = reviews();
    await open("/reviews", (path, method, body) =>
      path.startsWith("other:")
        ? new Promise(() => {})
        : answer(path, method, body),
    );
    await page.getByText("Fix 3", { exact: true }).waitFor();
    await page.locator('[data-count="3"]').waitFor();
    await page.evaluate(() => Reflect.get(window, "openWorkspace")("other:"));
    await page.getByRole("status", { name: "Loading fixes" }).waitFor();
    assert.equal(await page.getByText("Fix 3", { exact: true }).count(), 0);
    assert.equal(await page.locator('[data-count="3"]').count(), 0);
    assert.equal(await page.getByText("owner/shop").count(), 0);
  },
);

const comeBack = (page: Page) =>
  page.evaluate(() => window.dispatchEvent(new Event("focus")));

await check(
  "An unsent comment outlives its pull request",
  async (page, width, open) => {
    const { state, answer } = reviews();
    await open("/reviews/owner/shop/pull/2", answer);
    await page.getByRole("textbox", { name: "Comment" }).fill("Keep this text");
    state.closed = true;
    await comeBack(page);
    await page
      .getByText(/^Closed/)
      .first()
      .waitFor();
    await page.getByText("Unsent comment", { exact: true }).waitFor();
    assert(await page.getByText("Keep this text").isVisible());
    await page.getByRole("button", { name: "Discard comment" }).click();
    assert.equal(await page.getByText("Keep this text").count(), 0);
  },
);

await check(
  "A failed refresh keeps an open decision",
  async (page, _, open) => {
    const { state, answer } = reviews();
    let release = () => {};
    let held: Promise<void> | undefined;
    await open("/reviews/owner/shop/pull/2", async (...args) => {
      const waiting = held;
      if (waiting && args[0] === "/api/reviews/search" && !args[2].changes) {
        await waiting;
        return { status: 502, error: "Refresh failed." };
      }
      return answer(...args);
    });
    const request = page.getByRole("button", { name: "Request changes" });
    await request.waitFor();
    held = new Promise((resolve) => (release = resolve));
    await comeBack(page);
    await request.click();
    const text = page.getByRole("textbox", { name: "What should change?" });
    await text.fill("Use the saved key");
    release();
    held = undefined;
    await page.waitForTimeout(200);
    assert.equal(await text.inputValue(), "Use the saved key");
    await page.getByRole("button", { name: "Cancel" }).click();
    // Refreshes go on once the window closes.
    state.closed = true;
    await comeBack(page);
    await page
      .getByText(/^Closed/)
      .first()
      .waitFor();
  },
);

await check("Next and Previous keep keyboard focus", async (page, _, open) => {
  const { answer } = reviews();
  await open("/reviews/owner/shop/pull/2", answer);
  for (const name of ["Next review", "Previous review"]) {
    const button = page.getByRole("button", { name });
    await button.focus();
    await page.keyboard.press("Enter");
    await page.waitForURL(/pull\/[13]$|pull\/2$/);
    await page.locator("[data-review-ready]").waitFor();
    await page.waitForFunction(
      () => document.activeElement !== document.body,
      undefined,
      { timeout: 1500 },
    );
    const focused = await page.evaluate(
      () =>
        document.activeElement?.getAttribute("aria-label") ??
        document.activeElement?.className,
    );
    // At the end of the queue the button is off, so the title takes focus.
    assert([name, "fix-title"].includes(focused!), String(focused));
  }
});

await check(
  "New comments appear after more files load",
  async (page, _, open) => {
    const { state, answer } = reviews();
    state.many = true;
    await open("/reviews/owner/shop/pull/2", answer);
    await page.getByText("First comment").waitFor();
    await page.getByRole("tab", { name: /Files changed/ }).click();
    await page.getByRole("button", { name: "Load more files" }).click();
    const last = page.getByRole("button", { name: /file-20\.ts/ });
    await last.waitFor();
    state.notes.push("Second comment");
    await comeBack(page);
    await page.getByRole("tab", { name: /Conversation/ }).click();
    await page.getByText("Second comment").waitFor();
    await page.getByRole("tab", { name: /Files changed/ }).click();
    assert.equal(await last.count(), 1);
  },
);

await check(
  "Changing the scope asks before dropping edits",
  async (page, _, open) => {
    let asked = "";
    page.on("dialog", (dialog) => {
      asked = dialog.message();
      void dialog.dismiss();
    });
    await page.addInitScript(() =>
      Object.defineProperty(window, "navigation", { value: undefined }),
    );
    const hash = "#workspace/triggers?detail=shop%3Aone";
    await open("/?view=scope" + hash);
    const limit = page.getByLabel("Limit");
    await limit.fill("38");
    for (const field of ["Project", "Agent"]) {
      asked = "";
      await page.getByLabel(field, { exact: true }).selectOption({ index: 1 });
      assert.equal(asked, "Discard unsaved changes?", field);
      assert.equal(new URL(page.url()).hash, hash);
    }
    // A failed background read keeps the form on screen.
    await page.evaluate(() => Reflect.get(window, "fail")(502));
    await page.getByRole("alert").first().waitFor();
    assert.equal(await limit.inputValue(), "38");
  },
);

await check(
  "Saving a provider key stays on its page",
  async (page, _, open) => {
    const keys: object[] = [];
    await open("/?view=keys", (path, method, body) => {
      if (method === "PUT")
        keys.push({
          ...body,
          apiKey: undefined,
          configured: true,
          validated: true,
          isDefault: !keys.length,
          updatedAt: null,
        });
      if (method === "DELETE") keys.length = 0;
      return { keys };
    });
    await page.getByLabel("Key name").fill("Team key");
    await page.locator("#openai-key").fill("sk-test-value");
    await page.getByRole("button", { name: "Validate and save" }).click();
    const saved = page.getByLabel("Saved key");
    await page.getByRole("button", { name: "Remove key" }).waitFor();
    assert.match(
      await saved.evaluate(
        (el) => (el as HTMLSelectElement).selectedOptions[0]!.text,
      ),
      /^Team key/,
    );
    assert.equal(await page.locator("#openai-key").inputValue(), "");
    assert.equal(
      await page.evaluate(() => Reflect.get(window, "left")),
      undefined,
    );
  },
);

await check("Saving a credential stays on its page", async (page, _, open) => {
  await open("/?view=credential");
  const password = page.locator('input[type="password"]').first();
  const project = page.getByRole("combobox", { name: "Project" });
  await project.click();
  await page.getByRole("option", { name: "Blog", exact: true }).click();
  await page.getByText("No test login is saved.", { exact: true }).waitFor();
  await page
    .getByLabel(/username/i)
    .first()
    .fill("maya");
  await password.fill("not-a-real-password");
  await page.getByRole("button", { name: "Save credential" }).click();
  await page.waitForFunction(
    () => Reflect.get(window, "notice") === "Credential saved.",
  );
  await page.waitForFunction(
    () =>
      document.querySelector<HTMLInputElement>('input[type="password"]')
        ?.value === "",
  );
  // The page shows what was saved, for the project it was saved in.
  await page.getByText("A test login is saved.").waitFor();
  assert.match(await project.innerText(), /Blog/);
  await page
    .getByRole("button", { name: "Save credential" })
    .waitFor({ state: "detached" });
  await project.click();
  await page.getByRole("option", { name: "Shop", exact: true }).click();
  await page.getByText("No test login is saved.", { exact: true }).waitFor();
  assert.equal(
    await page.evaluate(() => Reflect.get(window, "left")),
    undefined,
  );
});

await check(
  "The copy hint is readable on public pages",
  async (page, _, open) => {
    await open("/?view=copy");
    await page.getByRole("button").focus();
    const hint = "[data-radix-popper-content-wrapper] > div";
    await page.locator(hint).waitFor();
    await readable(page.locator(hint));
  },
);

await check(
  "A refused save returns the focus only if nobody moved it",
  async (page, _, open) => {
    let refuse = () => {};
    await open("/?view=rules", (path, method) => {
      if (method === "PUT")
        return new Promise((done) => {
          refuse = () => done({ status: 409, error: "Connect GitHub." });
        });
      if (path.endsWith("/repairs"))
        return { settings: repairSettingsSchema.parse({ enabled: false }) };
      if (path === "/api/deployments/github")
        return {
          installations: [{ installation_id: 42, account_login: "acme" }],
        };
      return { repositories: [{ full_name: "acme/shop" }] };
    });
    await page.getByRole("switch").first().click();
    const save = page.getByRole("button", { name: "Save", exact: true });
    const search = page.getByLabel("Search settings");
    for (const moved of [false, true]) {
      await save.press("Enter");
      await page.getByRole("button", { name: "Save settings" }).click();
      await page.getByRole("button", { name: "Saving…" }).waitFor();
      if (moved) await search.focus();
      refuse();
      await save.and(page.locator(":enabled")).waitFor();
      await page.getByRole("alert").getByText("Connect GitHub.").waitFor();
      // Two frames, so a late focus would show.
      await page.evaluate(
        () =>
          new Promise((done) =>
            requestAnimationFrame(() => requestAnimationFrame(done)),
          ),
      );
      await (moved ? search : save)
        .and(page.locator(":focus"))
        .waitFor({ timeout: 2000 });
    }
  },
);

await check("Changed lines say added or removed", async (page, _, open) => {
  await open("/?view=diff");
  const text = await page.locator("main").ariaSnapshot();
  assert.match(text, /[−-] ?removed total = 10/);
  assert.match(text, /\+ ?added total = 20/);
});

await check(
  "Hold to revoke accepts a click without a press",
  async (page, _, open) => {
    await open("/?view=hold");
    const button = page.getByRole("button");
    const confirmed = () =>
      page.evaluate(() => Reflect.get(window, "confirmed") ?? 0);
    // A mouse tap and an interrupted click still do nothing.
    await button.click();
    await page.waitForTimeout(800);
    assert.equal(await confirmed(), 0);
    await button.evaluate((el: HTMLElement) => el.click());
    await page.waitForTimeout(150);
    await button.evaluate((el: HTMLElement) => el.click());
    await page.waitForTimeout(800);
    assert.equal(await confirmed(), 0);
    await button.evaluate((el: HTMLElement) => el.click());
    await page.waitForFunction(() => Reflect.get(window, "confirmed") === 1);
    assert.equal(await confirmed(), 1);
  },
);

await browser.close();
server.closeAllConnections();
server.close();
assert.deepEqual(failures, []);
