// Failures: a tool result that shows several screenshots waits for each saved
// one in turn before the model can go on; screenshots come out of order; an
// omitted one stops the others; a missing or damaged one is sent as nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { AgentsAPI } from "../src/provider.ts";

test("a tool result reads its screenshots together", async () => {
  class Provider extends AgentsAPI {
    images = (imageEvidenceIds: string[]) =>
      this.toolImages({ success: true, output: "{}", imageEvidenceIds });
  }
  const api = new Provider("sk-test-offline");
  const image = (name: string) => ({
    mediaType: "image/jpeg",
    data: `/9j/${Buffer.from(name).toString("base64").replaceAll("=", "")}`,
  });
  const ids: string[] = Array.from({ length: 5 }, () => randomUUID());
  const saved = new Map<string, unknown>(ids.map((id) => [id, image(id)]));
  let open = 0,
    most = 0;
  api.readImage = async (id) => {
    most = Math.max(most, ++open);
    // The first takes longest, so order can't come from the answers.
    await new Promise((resolve) =>
      setTimeout(resolve, 50 - ids.indexOf(id) * 10),
    );
    open--;
    if (!saved.has(id)) throw new Error("Saved evidence is missing.");
    return saved.get(id);
  };
  assert.deepEqual(await api.images(ids), ids.map(image));
  assert.equal(most, 5);

  // Null means that the workspace left this screenshot out.
  saved.set(ids[1]!, null);
  assert.deepEqual(
    await api.images(ids),
    ids.filter((id) => id !== ids[1]).map(image),
  );
  saved.set(ids[1]!, undefined);
  await assert.rejects(api.images(ids));
  saved.set(ids[1]!, { mediaType: "image/png", data: "/9j/AAAA" });
  await assert.rejects(api.images(ids), /media type/);
  saved.delete(ids[1]!);
  saved.delete(ids[3]!);
  await assert.rejects(api.images(ids), /missing/);
  await assert.rejects(api.images([...ids, randomUUID()]));
  assert.deepEqual(await api.images([]), []);
});
