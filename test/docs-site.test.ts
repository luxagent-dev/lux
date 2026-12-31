// The docs are their own app in docs/. Failures: the API description, colors or
// fonts there fall behind the product, a link goes nowhere, a page has no place
// in the sidebar, or a page names a button that the product no longer has.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { listed, navigation } from "../docs/lib/navigation.ts";
import { MOST, find, marks, type IndexedPage } from "../docs/lib/search.ts";
import { colored } from "../docs/lib/code.ts";
import { customerGuide } from "../src/customer-guide.ts";
import { customerInputSchemas } from "../src/customer-inputs.ts";
import { API_FILE, docsApi, docsPages } from "../scripts/docs-api.ts";

const root = join(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const pages = docsPages();
const slug = (heading: string) =>
  heading
    .toLowerCase()
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/\s/g, "-");

test("the API description matches the code that serves the API", () => {
  const api = JSON.parse(readFileSync(API_FILE, "utf8"));
  assert.deepEqual(
    api,
    JSON.parse(docsApi()),
    "Run node scripts/docs-api.ts and bun fmt docs/api.json",
  );
  const update = api.paths["/account/launch-defaults"].patch;
  assert.equal(update["x-permission"], "write");
  assert.equal(update["x-company-permission"], "admin");
  assert.equal(update["x-company-token"], "Full access");
});

test("the docs use the product's colors and the homepage's fonts", () => {
  const flat = (css: string) => css.replace(/\s+/g, " ");
  const product = flat(read("web/style.css"));
  const tokens = flat(read("docs/app/docs.css")).match(
    /--console-[\w-]+: [^;]+;/g,
  );
  assert.ok(tokens && tokens.length > 10);
  for (const token of tokens)
    assert.ok(product.includes(token), `web/style.css has no ${token}`);
  for (const font of readdirSync(join(root, "docs/app/fonts")))
    assert.ok(
      readFileSync(join(root, "docs/app/fonts", font)).equals(
        readFileSync(join(root, "app/homepage/fonts", font)),
      ),
      `${font} differs from the homepage's`,
    );
});

test("each page is in the sidebar once, and each link has a page", () => {
  assert.deepEqual(
    listed.map(({ href }) => href).toSorted(),
    pages.map(({ href }) => href).toSorted(),
  );
  // The headings of a page, as the addresses that links use.
  const parts = new Map(
    pages.map(({ href, text }) => [
      href,
      [...text.matchAll(/^#{2,3} (.+)$/gm)].map((match) => slug(match[1]!)),
    ]),
  );
  // redirects.json has the pages of luxagent.dev that move here at launch.
  const moved = Object.values(
    JSON.parse(read("docs/redirects.json")) as Record<string, string>,
  );
  const links = [
    ...moved.map((link) => ({ file: "redirects.json", link })),
    ...pages.flatMap(({ file, text }) =>
      [...text.matchAll(/(?:\]\(|href=")(\/[^)"]*)/g)].map((match) => ({
        file,
        link: match[1]!,
      })),
    ),
  ];
  for (const { file, link } of links) {
    const [path = "", part] = link.split("#");
    assert.ok(parts.has(path), `${file} links to ${link}`);
    if (part)
      assert.ok(parts.get(path)!.includes(part), `${file} links to ${link}`);
  }
});

test("the sidebar lists the operations of each API page, in order", () => {
  for (const { href, children = [] } of navigation.flatMap(
    (group) => group.pages,
  )) {
    const text = pages.find((page) => page.href === href)!.text;
    const found = [...text.matchAll(/^## (.+)\n+<Operation\s+id="(\w+) /gm)];
    const parts = children.filter(({ method }) => method);
    assert.deepEqual(
      parts.map(({ href: to, method }) => [to, method]),
      found.map(([, heading, method]) => [`${href}#${slug(heading!)}`, method]),
    );
  }
});

test("each API sample sends a request that Lux accepts, in every language", async () => {
  const run = promisify(execFile);
  const folder = mkdtempSync(join(tmpdir(), "lux-docs-"));
  const seen = new Map<string, object>();
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (part) => (body += part));
    request.on("end", () => {
      const { "idempotency-key": key, authorization } = request.headers;
      const [, sample = "", path = "/"] =
        /^\/(\w+)(\/.*)?$/.exec(request.url!) ?? [];
      seen.set(sample, {
        method: request.method,
        path,
        authorization,
        key: key === undefined ? false : key.length >= 16,
        type: body ? request.headers["content-type"] : undefined,
        body: body ? JSON.parse(body) : undefined,
      });
      response.setHeader("content-type", "application/json");
      response.end("{}");
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  const id = "0d9b7a52-6f0e-4c1f-9a55-3f1f0c6f2b11";
  const env = {
    ...process.env,
    LUX_TOKEN: "token",
    AGENT_ID: id,
    RUN_ID: id,
    FINDING_ID: id,
    PROJECT_ID: id,
  };
  try {
    const samples = pages.flatMap(({ file, text }) =>
      [...text.matchAll(/<Samples>([^]*?)<\/Samples>/g)].map((match) => ({
        file,
        code: [...match[1]!.matchAll(/```(\w+).*\n([^]*?)\n```/g)],
      })),
    );
    assert.ok(samples.length > 15);
    await Promise.all(
      samples.map(async ({ file, code }, index) => {
        assert.deepEqual(
          code.map(([, language]) => language),
          ["bash", "ts", "python"],
          file,
        );
        const sent = [];
        for (const [, language = "", text = ""] of code) {
          const name = `s${index}${language}`;
          const path = join(
            folder,
            `${name}.${language === "ts" ? "mts" : language}`,
          );
          writeFileSync(
            path,
            text.replace(
              "https://luxagent.dev/api/v1",
              `http://127.0.0.1:${port}/${name}`,
            ),
          );
          const program = { bash: "bash", ts: process.execPath }[language];
          await run(program ?? "python3", [path], { env, timeout: 20_000 });
          sent.push(seen.get(name));
        }
        assert.ok(sent[0], `${file} sent nothing`);
        assert.deepEqual(sent[1], sent[0], `${file}, TypeScript`);
        assert.deepEqual(sent[2], sent[0], `${file}, Python`);
        const { method, path, authorization, body } = sent[0] as {
          method: string;
          path: string;
          authorization: string;
          body?: unknown;
        };
        assert.equal(authorization, "Bearer token");
        const known = path.replace(id, "{id}");
        assert.ok(
          known === "/" ||
            customerGuide.operations.some(
              (item) => item[0] === method && item[1] === known,
            ),
          `${file} calls ${method} ${known}`,
        );
        if (body !== undefined)
          customerInputSchemas[`${method} ${known}`]!.parse(body);
      }),
    );
  } finally {
    server.close();
    rmSync(folder, { recursive: true });
  }
});

test("search shows titles, then headings, then text, and never a wall", () => {
  const page = (
    title: string,
    detail: string,
    headings: string[] = [],
    words = "",
  ): IndexedPage => ({
    url: `/${slug(title)}`,
    title,
    detail,
    group: "Guides",
    headings: headings.map((name) => ({ id: slug(name), title: name })),
    text: [{ id: slug(headings[0] ?? ""), words }],
  });
  const index = [
    page("Webhooks", "Send bugs elsewhere.", ["Events"], "A run failed."),
    page("Pay for runs", "Credits or your own key.", ["Lux credits"]),
    page("How a run works", "What Lux reads.", ["When a run ends"]),
    ...Array.from({ length: 20 }, (_, at) =>
      page(`Page ${at}`, "Other.", ["Part"], "One run more."),
    ),
  ];
  const urls = (query: string) => find(index, query).map(({ url }) => url);
  assert.deepEqual(urls("run").slice(0, 3), [
    "/pay-for-runs",
    "/how-a-run-works",
    "/how-a-run-works#when-a-run-ends",
  ]);
  assert.equal(urls("run").length, MOST);
  assert.equal(urls("credits")[0], "/pay-for-runs");
  assert.equal(urls("credits")[1], "/pay-for-runs#lux-credits");
  // A plural finds the singular, and every word has to match.
  assert.equal(urls("webhook")[0], "/webhooks");
  assert.deepEqual(urls("webhooks zzz"), []);
  assert.deepEqual(urls("  "), []);
  assert.doesNotThrow(() => urls("(run"));
  assert.deepEqual(
    marks("Pay for runs", "run").filter(({ hit }) => hit),
    [{ text: "run", hit: true }],
  );
});

test("search builds word patterns once per query across pages and sections", (t) => {
  const pages = ["First", "Second"].map((title) => ({
    url: `/${title}`,
    title,
    group: "Guides",
    detail: "",
    headings: [
      { id: "events", title: "Webhook events" },
      { id: "setup", title: "Setup" },
    ],
    text: [{ id: "setup", words: "Send webhook events." }],
  }));
  const patterns = t.mock.method(globalThis, "RegExp");
  const results = find(pages, "webhooks events");
  assert.ok(
    patterns.mock.callCount() <= 2,
    `Built ${patterns.mock.callCount()} patterns`,
  );
  assert.deepEqual(
    results.map(({ url }) => url),
    ["/First#events", "/Second#events", "/First#setup", "/Second#setup"],
  );
});

test("coloring code keeps every character", () => {
  for (const { file, text } of pages)
    for (const [, language, code] of text.matchAll(
      /^ *```(\w+).*\n([^]*?)\n *```/gm,
    ))
      assert.equal(
        colored(code!, language!)
          .map((line) => line.map((piece) => piece.text).join(""))
          .join("\n"),
        code,
        file,
      );
});

test("each picture has its size, both themes and a description", async () => {
  for (const { file, text } of pages)
    for (const [picture] of text.matchAll(/<Picture[^>]*\/>/g)) {
      const name = /name="([\w-]+)"/.exec(picture)?.[1];
      assert.match(picture, /alt="[^"]{20,}"/, file);
      for (const theme of ["dark", "light"]) {
        const path = join(root, `docs/public/pictures/${name}-${theme}.webp`);
        assert.ok(existsSync(path), `${file} has no ${theme} picture ${name}`);
        const { width, height } = await sharp(path).metadata();
        assert.ok(
          picture.includes(`width={${width / 2}}`) &&
            picture.includes(`height={${height / 2}}`),
          `${file} gives ${name} another size than ${width / 2} by ${height / 2}`,
        );
      }
    }
});

test("names in bold are names people see in Lux", () => {
  const product = ["web", "src"]
    .flatMap((folder) =>
      readdirSync(join(root, folder), { recursive: true, encoding: "utf8" })
        .filter((file) => /\.tsx?$/.test(file))
        .map((file) => read(join(folder, file))),
    )
    .join("\n")
    .replace(/\s+/g, " ");
  for (const { file, text } of pages)
    for (const [, name] of text.matchAll(/\*\*([^*]+)\*\*/g)) {
      const words = name!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      assert.match(
        product,
        new RegExp(`["'\`>] ?${words} ?["'\`<{]`),
        `${file} names ${name}, which Lux does not show`,
      );
    }
});
