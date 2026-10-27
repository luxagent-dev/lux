import assert from "node:assert/strict";

export async function queuedReleaseGate(cloud, request) {
  const selected = (await cloud.load()).release;
  assert(
    selected && selected.owner === request.owner,
    "This job does not own the selected release.",
  );
  assert.equal(selected.sha, request.sha, "The selected build changed.");
  assert.equal(
    selected.mainSha,
    request.mainSha,
    "The selected merge changed.",
  );
  assert.equal(
    await cloud.tree(selected.sha),
    selected.tree,
    "The checked source tree changed.",
  );
  assert.equal(
    await cloud.tree(selected.mainSha),
    selected.tree,
    "The merged source differs from the checked source.",
  );
  const main = await cloud.main();
  const included = await cloud.api(`/compare/${selected.mainSha}...${main}`);
  assert(
    ["ahead", "identical"].includes(included.status),
    "The selected merge is no longer in main.",
  );
  if (request.productionMainSha) {
    const forward = await cloud.api(
      `/compare/${request.productionMainSha}...${selected.mainSha}`,
    );
    assert(
      ["ahead", "identical"].includes(forward.status),
      "A newer production release is already active.",
    );
  }
  return selected;
}
