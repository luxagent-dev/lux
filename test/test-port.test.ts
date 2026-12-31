import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { nextReady } from "./next-ready.ts";
import { reservePorts, testPort } from "./test-port.ts";

test("two launches with the same first choice hold separate blocks", async () => {
  const first = await reservePorts(0);
  try {
    const second = await reservePorts(0);
    try {
      const ports = new Set<number>();
      for (const block of [first, second]) {
        for (let i = 0; i < 32; i++) {
          const port = block.next();
          assert(port >= 1024 && port < 32768);
          assert(!ports.has(port));
          ports.add(port);
        }
        assert.throws(() => block.next(), /No test ports/);
      }
    } finally {
      second.close();
    }
  } finally {
    first.close();
  }
  const ports = await Promise.all([testPort(), testPort()]);
  assert.notEqual(ports[0], ports[1]);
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
