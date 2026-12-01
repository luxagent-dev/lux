import assert from "node:assert/strict";

// started + different checked digest -> stopped -> updated/stopped -> started
// started + same checked digest -> unchanged
// stopped + same digest -> started; stopped + different digest -> updated -> started
// Foreign ownership, transient states, and failed/lost responses stop transitions.
// A repeated invocation first observes reality and resumes only a known state.
export async function updateDiscordImage(fly, before, prepared, { sha, app }) {
  assert.match(sha, /^[a-f0-9]{40}$/);
  assert.equal(prepared.sha, sha);
  assert.equal(prepared.machineId, before.id);
  assert.equal(before.config.metadata?.lux_service, "discord");
  assert.deepEqual(prepared.mounts, before.config.mounts);
  assert.equal(before.config.mounts?.length, 1);
  assert.match(app, /^[a-z0-9-]+$/);
  assert.match(prepared.image, /@sha256:[a-f0-9]{64}$/);
  assert.equal(prepared.image.split("@")[0], `registry.fly.io/${app}`);
  assert(
    ["started", "stopped"].includes(before.state),
    "The existing Discord transition has not finished.",
  );
  if (before.state === "started" && before.config.image === prepared.image)
    return before;
  const path = `/machines/${before.id}`;
  const wait = (state, instance) =>
    fly(
      `${path}/wait?state=${state}&instance_id=${encodeURIComponent(instance)}&timeout=45`,
    );
  let current = before;
  if (current.config.image !== prepared.image) {
    if (current.state === "started") {
      await fly(`${path}/stop`, { signal: "SIGTERM", timeout: "30s" });
      await wait("stopped", current.instance_id);
    }
    current = await fly(path);
    assert.equal(current.id, before.id);
    assert.equal(current.state, "stopped");
    assert.equal(
      current.config.image,
      before.config.image,
      "The Discord image changed outside this release.",
    );
    assert.deepEqual(current.config.mounts, prepared.mounts);
    assert(
      typeof current.instance_id === "string" && current.instance_id.length > 0,
    );
    // Preserve the complete current configuration, including credentials and
    // durable storage. This path cannot provision a machine or a volume.
    current = await fly(path, {
      current_version: current.instance_id,
      config: { ...current.config, image: prepared.image },
      skip_launch: true,
    });
    assert.equal(current.id, before.id);
    await wait("stopped", current.instance_id);
  }
  await fly(`${path}/start`, {});
  await wait("started", current.instance_id);
  const after = await fly(path);
  assert.equal(after.id, before.id);
  assert.equal(after.state, "started");
  assert.equal(after.config.image, prepared.image);
  assert.deepEqual(after.config.mounts, prepared.mounts);
  return after;
}
