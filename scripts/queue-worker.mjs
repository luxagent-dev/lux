import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";

const receipt = JSON.parse(await readFile("receipt.json", "utf8"));
assert.equal(receipt.sha, process.env.RELEASE_SHA);
const hash = createHash("sha256");
for await (const chunk of createReadStream("worker.oci")) hash.update(chunk);
assert.equal(
  hash.digest("hex"),
  receipt.archiveSha256,
  "The checked worker archive changed.",
);
execFileSync("podman", ["load", "-i", "worker.oci"], {
  stdio: ["ignore", "pipe", "inherit"],
  timeout: 120000,
});
const [image] = JSON.parse(
  execFileSync("podman", ["image", "inspect", receipt.workerId], {
    encoding: "utf8",
    timeout: 30000,
  }),
);
assert.equal(
  image.Id.replace(/^sha256:/, ""),
  receipt.workerId.replace(/^sha256:/, ""),
);
assert.equal(
  image.Config.Labels["org.opencontainers.image.revision"],
  receipt.sha,
  "The worker source does not match the checked source.",
);
await mkdir("test-results", { recursive: true });
await writeFile(
  "test-results/checked-worker.json",
  JSON.stringify({ sha: receipt.sha, image: receipt.workerId }, null, 2) + "\n",
);
console.log("The checked worker archive and source are confirmed.");
await rm("worker.oci");
