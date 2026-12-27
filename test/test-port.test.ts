import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { nextReady } from "./next-ready.ts";
import { portFor, testPort } from "./test-port.ts";
import { caseTasks } from "../scripts/test-cases.mjs";

test("test files and split cases get separate ports below the dynamic range", () => {
  const ports = new Set<number>();
  const files = [
    "test/performance-ui.mjs",
    "test/sign-in-page-browser.ts",
    "test/hosted-browser.ts",
    "test/design-explorer-browser.ts",
  ];
  const cases = ["browser", "hosted"]
    .flatMap((kind) => caseTasks(kind, files))
    .map((task) => task.id);
  for (const entry of new Set([...files, ...cases])) {
    for (let index = 0; index < 32; index++) {
      const port = portFor(entry, index);
      assert(port >= 1024 && port < 32768);
      assert(!ports.has(port));
      ports.add(port);
    }
    assert.throws(() => portFor(entry, 32), /No test ports/);
  }
  assert.notEqual(testPort(), testPort());
});

test("a listening neighbour cannot hide a failed server", async () => {
  let requests = 0;
  const other = createServer((_, res) => {
    requests++;
    res.writeHead(401).end();
  });
  other.listen(0, "127.0.0.1");
  await once(other, "listening");
  try {
    const address = other.address();
    assert(address && typeof address === "object");
    const child = spawn(
      "node",
      [
        "-e",
        `require("node:http").createServer().listen(${address.port},"127.0.0.1")`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    await assert.rejects(
      nextReady(
        child,
        `http://127.0.0.1:${address.port}`,
        "/api/state",
        10000,
        false,
      ),
      /EADDRINUSE/,
    );
    assert.equal(requests, 0);
  } finally {
    other.close();
    await once(other, "close");
  }
});
