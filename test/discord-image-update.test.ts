// Failure cases: a stale image receipt targets another machine/volume/source;
// failure advances to another mutation; a restart drops existing configuration;
// recovery repeats an already-completed image update or provisions a service.
import test from "node:test";
import assert from "node:assert/strict";
import { updateDiscordImage } from "../scripts/discord-image.mjs";
const sha = "a".repeat(40),
  app = "lux-test";
const image = `registry.fly.io/${app}@sha256:${"b".repeat(64)}`;
const initial = () => ({
  id: "machine1",
  instance_id: "old",
  state: "started",
  config: {
    image: "old-image",
    env: { DISCORD_BOT_TOKEN: "preserve-private-value" },
    guest: { cpus: 1, memory_mb: 512 },
    metadata: { lux_service: "discord" },
    mounts: [{ volume: "volume1", path: "/data" }],
    restart: { policy: "on-failure", max_retries: 10 },
  },
});
const receipt = () => ({
  sha,
  image,
  machineId: "machine1",
  mounts: initial().config.mounts,
});
function transport(machine = initial(), failure = "") {
  let current = structuredClone(machine);
  const calls: { path: string; body?: any }[] = [];
  return {
    calls,
    async fly(path: string, body?: any) {
      calls.push({ path, body });
      if (body && failure && path.endsWith(failure))
        throw Error("lost response");
      if (path.includes("/wait?")) return current;
      if (path.endsWith("/stop")) current.state = "stopped";
      else if (path.endsWith("/start")) current.state = "started";
      else if (body) {
        assert.equal(path, "/machines/machine1");
        assert.equal(body.skip_launch, true);
        assert.equal(body.current_version, current.instance_id);
        assert.deepEqual(
          { ...body.config, image: "old-image" },
          machine.config,
        );
        current = { ...current, instance_id: "new", config: body.config };
      }
      return structuredClone(current);
    },
  };
}
test("a checked image updates only the existing service and preserves its whole configuration", async () => {
  const before = initial(),
    t = transport(before);
  const after = await updateDiscordImage(t.fly, before, receipt(), {
    sha,
    app,
  });
  assert.equal(after.id, before.id);
  assert.equal(after.state, "started");
  assert.equal(after.config.image, image);
  assert.deepEqual(after.config.env, before.config.env);
  assert.deepEqual(after.config.mounts, before.config.mounts);
  assert.equal(t.calls.filter((c) => c.path.endsWith("/stop")).length, 1);
  assert.equal(t.calls.filter((c) => c.body?.config).length, 1);
  assert.equal(t.calls.filter((c) => c.path.endsWith("/start")).length, 1);
  const current = { ...before, config: { ...before.config, image } };
  const repeat = transport(current);
  await updateDiscordImage(repeat.fly, current, receipt(), { sha, app });
  assert.equal(repeat.calls.length, 0);
  const stopped = { ...current, state: "stopped" };
  const recover = transport(stopped);
  await updateDiscordImage(recover.fly, stopped, receipt(), { sha, app });
  assert.equal(recover.calls.filter((c) => c.body?.config).length, 0);
  assert.equal(
    recover.calls.filter((c) => c.path.endsWith("/start")).length,
    1,
  );
});
test("foreign receipts and failed transitions never advance to another mutation", async () => {
  for (const change of [
    { sha: "c".repeat(40) },
    { machineId: "other" },
    { mounts: [{ volume: "other", path: "/data" }] },
    { image: `registry.fly.io/other@sha256:${"b".repeat(64)}` },
    { image: `registry.fly.io/${app}:latest` },
  ]) {
    const t = transport();
    await assert.rejects(
      updateDiscordImage(
        t.fly,
        initial(),
        { ...receipt(), ...change },
        { sha, app },
      ),
    );
    assert.equal(t.calls.length, 0);
  }
  for (const failure of ["/stop", "/machine1"]) {
    const t = transport(initial(), failure);
    await assert.rejects(
      updateDiscordImage(t.fly, initial(), receipt(), { sha, app }),
    );
    assert(!t.calls.some((c) => c.path.endsWith("/start")));
  }
});
