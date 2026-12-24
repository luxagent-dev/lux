// Failures: cleanup removes another package's versions, the current digest, or
// an image still used by a recent run; repeated builds retain unbounded history.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  obsoleteWorkerImages,
  pruneLocalWorkerImages,
} from "../scripts/ci-images.mjs";
test("worker cache retention is bounded and preserves current or recent images", () => {
  const now = Date.parse("2026-12-01T20:00:00Z");
  const versions = Array.from({ length: 30 }, (_, i) => ({
    id: i + 1,
    name: `sha256:${String(i).padStart(64, "0")}`,
    created_at: new Date(now - (i + 2) * 86400000).toISOString(),
    metadata: { container: { tags: [`sha-${String(i).padStart(40, "0")}`] } },
  }));
  const protectedDigest = versions[29]!.name;
  const deleted = obsoleteWorkerImages(versions, [protectedDigest], now);
  assert.equal(deleted.length, 9);
  assert(!deleted.some((v: any) => v.name === protectedDigest));
  const foreign = {
    ...versions[28],
    id: 90,
    metadata: { container: { tags: ["unrelated"] } },
  };
  assert(
    !obsoleteWorkerImages([...versions, foreign], [protectedDigest], now).some(
      (v: any) => v.id === 90,
    ),
  );
  const recent = {
    ...versions[28],
    id: 91,
    created_at: new Date(now).toISOString(),
  };
  assert(
    !obsoleteWorkerImages([...versions, recent], [protectedDigest], now).some(
      (v: any) => v.id === 91,
    ),
  );
});

// Local failures: images pulled by digest have no tag and accumulate forever;
// cleanup removes an image that a job named or is using, or another project's
// image; one undeletable image fails a checked build.
const repository = "ghcr.io/luxagent-dev/lux-ci-worker";
const day = 86400;
const hex = (value: number, length: number) =>
  value.toString(16).padStart(length, "0");
function localImage(index: number, extra: Record<string, unknown> = {}) {
  const digest = `${repository}@sha256:${hex(index, 64)}`;
  return {
    Id: hex(index, 64),
    Names: [digest],
    RepoDigests: [digest],
    Labels: { "org.opencontainers.image.revision": hex(index, 40) },
    Created: Math.floor(Date.now() / 1000) - (index + 2) * day,
    ...extra,
  };
}
async function prune(
  images: unknown[],
  protectedImages: string[] = [],
  rmi = "",
) {
  const root = await mkdtemp(join(tmpdir(), "lux-prune-"));
  const path = process.env.PATH;
  try {
    await writeFile(join(root, "images.json"), JSON.stringify(images));
    await writeFile(
      join(root, "podman"),
      `#!/usr/bin/env node
const{appendFileSync,readFileSync}=require('node:fs');
const args=process.argv.slice(2);appendFileSync(${JSON.stringify(join(root, "calls"))},JSON.stringify(args)+'\\n');
if(args[0]==='images')process.stdout.write(readFileSync(${JSON.stringify(join(root, "images.json"))}));
if(args[0]==='rmi'){${rmi}}
`,
      { mode: 0o755 },
    );
    process.env.PATH = `${root}:${path}`;
    pruneLocalWorkerImages(protectedImages);
    const calls: string[][] = (await readFile(join(root, "calls"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const removal = calls.filter((args) => args[0] === "rmi");
    assert(removal.length <= 1);
    assert(!removal.flat().some((arg) => /^(-f|--force|-a|--all)$/.test(arg)));
    return (removal[0] || []).filter((arg) => /^[a-f0-9]{64}$/.test(arg));
  } finally {
    process.env.PATH = path;
    await rm(root, { recursive: true, force: true });
  }
}
test("local cleanup bounds tagged and digest-only worker images", async () => {
  const pulled = Array.from({ length: 23 }, (_, i) => localImage(i));
  const built = localImage(23, {
    Names: [`${repository}:sha-${hex(23, 40)}`],
  });
  const dependencies = Array.from({ length: 10 }, (_, i) =>
    localImage(100 + i, {
      Names: [`${repository}:deps-${hex(i, 64)}`],
      Labels: {},
    }),
  );
  assert.deepEqual(
    (await prune([...pulled, built, ...dependencies])).sort(),
    [20, 21, 22, 23, 108, 109].map((i) => hex(i, 64)),
  );
  assert.deepEqual(await prune(pulled.slice(0, 20)), []);
});
test("local cleanup keeps images that this job, another job, or another project uses", async () => {
  const images = Array.from({ length: 20 }, (_, i) => localImage(i));
  const current = localImage(30, {
    // Podman can record a local and a registry digest for one image.
    RepoDigests: [
      `${repository}@sha256:${hex(999, 64)}`,
      `${repository}@sha256:${hex(30, 64)}`,
    ],
  });
  const named = localImage(31, {
    Names: [
      `${repository}@sha256:${hex(31, 64)}`,
      "localhost/lux-local-1234-worker:latest",
    ],
  });
  const foreign = localImage(32, {
    Names: [`docker.io/library/node:sha-${hex(32, 40)}`],
  });
  const similar = localImage(33, {
    Names: [`${repository}-other:sha-${hex(33, 40)}`],
  });
  const unlabelled = localImage(34, { Labels: null });
  assert.deepEqual(
    await prune(
      [...images, current, named, foreign, similar, unlabelled, localImage(35)],
      [`${repository}@sha256:${hex(30, 64)}`],
    ),
    [hex(35, 64)],
  );
});
test("a local cleanup failure is reported without failing the checked image", async (t) => {
  const warning = t.mock.method(console, "warn", () => {});
  const images = Array.from({ length: 21 }, (_, i) => localImage(i));
  await prune(images, [], "console.error('image is in use');process.exit(2);");
  assert.equal(warning.mock.callCount(), 1);
  assert.match(String(warning.mock.calls[0]!.arguments[0]), /image is in use/);
});
