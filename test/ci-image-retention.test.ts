// Failures: cleanup removes another package's versions, the current digest, or
// an image still used by a recent run; repeated builds retain unbounded history.
import test from "node:test";
import assert from "node:assert/strict";
import { obsoleteWorkerImages } from "../scripts/ci-images.mjs";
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
