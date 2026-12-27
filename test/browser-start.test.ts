// A stand-in for Chromium that hangs, then hands over to the real one. A live
// release test lost 180 seconds to a browser that hung while it started.
//
// Failures: a browser that hangs while starting ends the run after three
// minutes; the hung process is left running; a browser that can never start is
// started again and again; a start that fails for another reason is repeated.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { chromium } from "playwright";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { X509Certificate } from "node:crypto";
import { browserCertificate } from "../src/browser-certificate.ts";
import { startBrowser } from "../src/browser-network.ts";

test("browser calls use the configured network route", async () => {
  const listener = createSocket("udp4");
  listener.bind(0, "127.0.0.1");
  await once(listener, "listening");
  let packets = 0;
  listener.on("message", () => packets++);
  const sample = async (browser: Awaited<ReturnType<typeof startBrowser>>) => {
    try {
      const page = await browser.newPage();
      await page.evaluate(async (port) => {
        const connection = new RTCPeerConnection({
          iceServers: [{ urls: "stun:127.0.0.1:" + port }],
        });
        connection.createDataChannel("test");
        await connection.setLocalDescription(await connection.createOffer());
        await new Promise((resolve) => setTimeout(resolve, 1000));
        connection.close();
      }, listener.address().port);
    } finally {
      await browser.close();
    }
  };
  try {
    await sample(await chromium.launch());
    assert(packets > 0);
    packets = 0;
    await sample(await startBrowser());
    assert.equal(packets, 0);
  } finally {
    listener.close();
  }
});

test("each browser gets a local certificate without command line tools", async () => {
  const env = { ...process.env };
  try {
    process.env.PATH = "";
    const first = browserCertificate();
    const cert = new X509Certificate(first.cert);
    assert(cert.verify(cert.publicKey));
    assert.equal(cert.checkIP("127.0.0.1"), "127.0.0.1");
    assert.notEqual(first.hash, browserCertificate().hash);
    const browser = await startBrowser({ env });
    await browser.close();
  } finally {
    process.env.PATH = env.PATH;
  }
});

// Never answers, but closes when asked, so the test skips the 30 seconds that
// Playwright allows a browser to close.
const hang = `exec "${process.execPath}" -e '
let text = "";
require("node:fs").createReadStream(null, { fd: 3 }).on("data", (data) => {
  text += data;
  if (text.includes("Browser.close")) process.exit();
});
setTimeout(process.exit, 60000);'`;

async function start(hangs: number, body = hang) {
  const directory = await mkdtemp(join(tmpdir(), "lux-browser-start-"));
  try {
    // The headless shell has its own folder next to the full browser's.
    const real = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { chromium } from "playwright";
         const browser = await chromium.launch();
         const { execFileSync } = await import("node:child_process");
         const line = execFileSync("ps", ["-A", "-ww", "-o", "ppid=,command="]).toString().split("\\n").find((line) => line.trim().startsWith(process.pid + " ") && line.includes("--remote-debugging-pipe"));
         console.log(line.trim().replace(/^\\d+ /, "").split(" --")[0]);
         await browser.close();`,
      ],
      { timeout: 60000 },
    )
      .toString()
      .trim();
    let browsers = dirname(real);
    while (!basename(browsers).startsWith("chromium"))
      browsers = dirname(browsers);
    const fake = join(directory, relative(dirname(browsers), real));
    await mkdir(dirname(fake), { recursive: true });
    const starts = join(directory, "starts");
    await writeFile(
      fake,
      `#!/bin/sh
echo $$ >>"${starts}"
[ "$(wc -l <"${starts}")" -gt ${hangs} ] && exec "${real}" "$@"
${body}
`,
    );
    await chmod(fake, 0o755);
    const from = Date.now();
    const result = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { startBrowser } from "./src/browser-network.ts";
         try {
           const browser = await startBrowser({ timeout: 2000 });
           const page = await browser.newPage();
           await page.setContent("<h1>Started</h1>");
           console.log(await page.locator("h1").textContent());
           await browser.close();
         } catch (error) { console.log("Failed: " + error.message); }`,
      ],
      {
        env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: directory },
        timeout: 60000,
      },
    ).toString();
    const pids = (await readFile(starts, "utf8")).trim().split("\n");
    const running = pids.filter((pid) => {
      try {
        return process.kill(Number(pid), 0);
      } catch {
        return false;
      }
    });
    return { result, starts: pids.length, running, ms: Date.now() - from };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("a browser that hangs while starting is started again", async (t) => {
  assert(chromium.executablePath());
  const steps: Record<string, unknown> = {};
  await t.test("it works the second time", async () => {
    const hung = (steps.hungOnce = await start(1));
    assert.match(hung.result, /^Started/);
    assert.equal(hung.starts, 2);
    assert.deepEqual(hung.running, []);
  });
  await t.test("it never starts", async () => {
    const never = (steps.neverStarts = await start(9));
    assert.match(never.result, /^Failed: .*Timeout/);
    assert.equal(never.starts, 2);
    assert.deepEqual(never.running, []);
  });
  await t.test("it stops with an error", async () => {
    const broken = (steps.broken = await start(9, "exit 1"));
    assert.match(broken.result, /^Failed: /);
    assert.equal(broken.starts, 1);
  });
  await mkdir("test-results", { recursive: true });
  await writeFile(
    "test-results/browser-start.json",
    JSON.stringify({
      command: "node --test test/browser-start.test.ts",
      steps,
    }) + "\n",
  );
});
