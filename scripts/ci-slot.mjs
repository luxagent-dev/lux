// Validation jobs share one machine and cannot see each other's load. Together
// they can start more browsers than its memory holds, and every test slows down.
// Each heavy process takes one of LUX_CI_SLOTS machine-wide slots first.
//
// Failure cases: a killed process keeps its slot (the kernel closes its socket);
// another process holds every slot (waiting is bounded, then work proceeds); the
// setting is absent or invalid (no limit, or an error); a nested process waits for
// the slot its parent holds (the setting is removed once a slot is taken).
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { setTimeout } from "node:timers/promises";

const take = (index) =>
  new Promise((done, fail) => {
    const server = createServer((socket) => socket.destroy());
    server.once("error", (error) =>
      error.code === "EADDRINUSE" ? done(null) : fail(error),
    );
    // Linux abstract sockets have no file to leave behind.
    server.listen({ path: `\0lux-ci-slot-${index}` }, () => {
      server.unref();
      done(server);
    });
  });

export async function takeSlot(
  count = process.env.LUX_CI_SLOTS,
  { maximumWaitMs = 180_000, pollMs = 200 } = {},
) {
  if (!count || process.platform !== "linux") return null;
  const slots = Number(count);
  assert(
    Number.isInteger(slots) && slots >= 1 && slots <= 64,
    "LUX_CI_SLOTS must be between 1 and 64.",
  );
  const deadline = Date.now() + maximumWaitMs;
  for (;;) {
    for (let index = 0; index < slots; index++) {
      const slot = await take(index);
      if (slot) return slot;
    }
    if (Date.now() >= deadline) {
      console.error("No validation slot became free. Continuing without one.");
      return null;
    }
    await setTimeout(pollMs);
  }
}
