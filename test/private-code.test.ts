// The parts of private repository runs that need no database.
//
// Failures: a link or a name such as ../x in the archive writes outside its
// folder in the sandbox; a long name is lost; an archive that a provider would
// refuse reaches paid work; a sandbox with private code can use the network, a
// web tool, a browser, a saved credential or a GitHub token; code that the
// agent pasted into an explanation is saved; plain words are removed.
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { AnthropicAgentsAPI } from "../src/anthropic-provider.ts";
import {
  codeArchive,
  REMOVED_CODE,
  withoutCopiedCode,
} from "../src/code-archive.ts";
import {
  GoogleAgentsAPI,
  memoryGoogleJournal,
} from "../src/google-provider.ts";
import { AgentsAPI } from "../src/provider.ts";
import { gitArchive } from "./private-github.ts";

const LONG = `${"packages/very-long-folder-name/".repeat(5)}total.ts`;
const CODE = [
  "export function total(items: Item[]) {",
  "  let sum = 0;",
  "  for (let i = 1; i < items.length; i++) {",
  "    sum += items[i].price * items[i].quantity;",
  "  }",
  "  return sum;",
  "}",
].join("\n");

const access = (code?: Buffer) => ({
  credentials: { SHOP_KEY: "saved-key" },
  mcps: [
    { name: "orders", url: "https://mcp.example", tools: ["refund"] },
  ] as never,
  mcpTools: ["orders/refund"],
  vaultIds: ["vault_1"],
  files: [],
  browser: { origin: "https://lux.test", runId: "run", token: "browser-token" },
  investigation: true,
  ...(code ? { code } : {}),
});
const login = { username: "maya", password: "saved-password" };
const request = (code: Buffer) =>
  [
    "Investigate.",
    "run",
    "attempt",
    login,
    "gpt-5.5",
    undefined,
    access(code),
  ] as unknown as Parameters<AgentsAPI["createVanilla"]>;

test("the archive keeps the code and nothing that leads outside it", async () => {
  const archive = await codeArchive(
    gitArchive(
      {
        "src/total.ts": CODE,
        [LONG]: "export const long = true;\n",
        "logo.png": randomBytes(500),
        "space name.md": "Read me.\n",
      },
      { outside: "/etc/passwd", "src/link.ts": "total.ts" },
    ),
  );
  assert.equal(archive.read("src/total.ts"), CODE);
  assert.equal(archive.read(LONG), "export const long = true;\n");
  assert.equal(archive.read("space name.md"), "Read me.\n");
  for (const path of ["outside", "src/link.ts", "logo.png", "../x"])
    assert.equal(archive.read(path), undefined, path);

  // The real setup command, in a folder of its own.
  const root = mkdtempSync(join(tmpdir(), "lux-sandbox-"));
  try {
    const { environment } = new AgentsAPI("key").vanillaRequest(
      ...request(archive.packed),
    );
    const here = (text: string) => text.replaceAll("/workspace", root);
    mkdirSync(join(root, "lux-code"));
    for (const file of environment.files as { path: string; data: string }[])
      writeFileSync(here(file.path), Buffer.from(file.data, "base64"));
    execFileSync("/bin/sh", [
      "-c",
      here(environment.setup_commands[0]!.command),
    ]);
    assert.equal(
      readFileSync(join(root, "repository/src/total.ts"), "utf8"),
      CODE,
    );
    assert(existsSync(join(root, "repository", LONG)));
    assert(!existsSync(join(root, "repository/outside")));
    assert(!existsSync(join(root, "lux-code")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// One tar entry with any name and type.
function entry(name: string, data = "", type = "0") {
  const header = Buffer.alloc(512);
  header.write(name, 0);
  header.write("0000644\0", 100);
  header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
  header.write(type, 156);
  header.write("ustar\x0000", 257);
  header.write("        ", 148);
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  const body = Buffer.alloc(Math.ceil(data.length / 512) * 512);
  body.write(data);
  return Buffer.concat([header, body]);
}
const packed = (...entries: Buffer[]) =>
  gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));

test("unsafe, damaged and very large archives", async () => {
  const mixed = await codeArchive(
    packed(
      entry("r/../../escape.ts", "x"),
      entry("../r/escape.ts", "x"),
      entry("/etc/escape", "x"),
      entry("r/hard", "", "1"),
      entry("r/soft", "", "2"),
      entry("r/device", "", "3"),
      entry("r/good.ts", "good"),
    ),
  );
  const names = execFileSync("tar", ["-tzf", "-"], { input: mixed.packed })
    .toString()
    .trim();
  // A leading slash is only an empty first folder, which is refused too.
  assert.equal(names, "r/good.ts");

  await assert.rejects(codeArchive(packed(entry("r/", "", "5"))), /no code/);
  await assert.rejects(
    codeArchive(gzipSync(entry("r/a.ts", "a".repeat(2000)).subarray(0, 700))),
    /incomplete copy/,
  );
  await assert.rejects(codeArchive(Buffer.from("no")), /unreadable copy/);
  await assert.rejects(
    codeArchive(
      packed(entry("r/data.txt", randomBytes(11_000_000).toString("hex"))),
    ),
    /too large.*compressed code is over 10 MB/,
  );
  await assert.rejects(
    codeArchive(packed(entry("r/data.txt", "a".repeat(50_000_001)))),
    /too large.*over 50 MB/,
  );
});

test("copied passages leave the explanations", () => {
  const archive = {
    texts: () => ["// Another file\nconst a = 1;\n", CODE],
  };
  const pasted = `The loop is wrong:\n${CODE.split("\n").slice(2, 5).join("\n   ")}\nIt starts at 1.`;
  const words =
    "The loop in `total` starts at `i = 1`, so the first item of `items` is never added to `sum`.";
  const twice = `${CODE} and again ${CODE}`;
  assert.deepEqual(withoutCopiedCode([pasted, words, twice, ""], archive), [
    `The loop is wrong:\n  ${REMOVED_CODE}\nIt starts at 1.`,
    words,
    `${REMOVED_CODE} and again ${REMOVED_CODE}`,
    "",
  ]);
  // Spaces and line breaks don't hide a copy.
  assert.equal(
    withoutCopiedCode([CODE.replaceAll("\n", " ")], archive)[0],
    REMOVED_CODE,
  );
  // A row of dashes in every file stays quick.
  const dashes = "-".repeat(20_000);
  const started = Date.now();
  withoutCopiedCode([dashes], { texts: () => [dashes, dashes] });
  assert(Date.now() - started < 5000);
});

test("OpenAI's sandbox gets the code and no way out", () => {
  const code = randomBytes(9_000_000);
  const sent = new AgentsAPI("key").vanillaRequest(...request(code));
  assert.deepEqual(sent.environment.network, { access: "disabled" });
  assert.deepEqual(sent.agent.tools, []);
  assert.deepEqual(sent.vault_ids, []);
  assert.deepEqual(sent.environment.env, {});
  const files = sent.environment.files as { data: string }[];
  const parts = files.map(({ data }) => Buffer.from(data, "base64"));
  assert(Buffer.concat(parts).equals(code));
  assert(parts.every((part) => part.length <= 5 * 1024 * 1024));
  const { files: _files, ...environment } = sent.environment;
  assert.doesNotMatch(
    JSON.stringify({ ...sent, environment }),
    /saved-key|saved-password|browser-token|mcp\.example|playwright/,
  );
  assert.match(sent.agent.instructions, /investigates a codebase/);
});

test("Anthropic's sandbox gets the code and no way out", async (t) => {
  const sent: Record<string, any> = {};
  const uploads: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const kind = new URL(request.url).pathname.split("/").at(-1)!;
      if (kind === "files") {
        const file = (await request.formData()).get("file") as File;
        uploads.push(await file.text());
        return Response.json({ id: `file_${uploads.length}` });
      }
      sent[kind] = await request.json();
      return Response.json(
        kind === "sessions"
          ? {
              id: "sesn_1",
              agent: { id: "agent_1", model: { id: "m" }, system: null },
              environment_id: "env_1",
              status: "running",
              created_at: "2026-12-01T00:00:00Z",
              metadata: {},
              usage: {},
            }
          : { id: `${kind}_1` },
      );
    },
  );
  const code = randomBytes(6_000_000);
  await new AnthropicAgentsAPI("key").createVanilla(...request(code));
  assert.deepEqual(sent.environments.config, {
    type: "cloud",
    networking: {
      type: "limited",
      allowed_hosts: [],
      allow_mcp_servers: false,
      allow_package_managers: false,
    },
  });
  assert.equal(sent.agents.tools.length, 1);
  assert.deepEqual(sent.agents.tools[0].configs, [
    { name: "web_fetch", enabled: false },
    { name: "web_search", enabled: false },
  ]);
  assert.deepEqual(sent.agents.mcp_servers, []);
  assert.deepEqual(sent.sessions.vault_ids, []);
  assert.doesNotMatch(sent.agents.system, /luxbrowser|bridge\.cjs|credentials/);
  const config = JSON.parse(uploads[0]!);
  assert(
    Buffer.concat(
      config.files.map((file: { data: string }) =>
        Buffer.from(file.data, "base64"),
      ),
    ).equals(code),
  );
  assert.deepEqual(config.env, {});
  assert.match(uploads[1]!, /config\.commands/);
  assert.doesNotMatch(uploads[1]!, /bridge\.cjs/);
  assert.doesNotMatch(
    JSON.stringify(sent),
    /saved-key|saved-password|browser-token|mcp\.example/,
  );
});

test("Gemini gets no private code", async () => {
  await assert.rejects(
    new GoogleAgentsAPI("key", memoryGoogleJournal()).createVanilla(
      ...request(Buffer.from("x")),
    ),
    /Gemini models can't read private repositories yet/,
  );
});
