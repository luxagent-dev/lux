import { setTimeout as pause } from "node:timers/promises";

// Shorter than the five seconds after which Lux gives up on a request. A request
// that Lux has left would still count as open.
const HOLD = 4000;

// Counts how much fake work is open at once, whatever the speed of the machine.
// After expect(5), work stays open until five are open together. It then stays
// open a little longer, so a sixth is counted too. If the five never come, the
// work goes on after four seconds and `most` stays too low for the test to pass.
export function workTogether() {
  let open = 0,
    most = 0,
    expected = 0,
    limit: NodeJS.Timeout | undefined,
    waiting: (() => void)[] = [];
  const release = () => {
    clearTimeout(limit);
    limit = undefined;
    expected = 0;
    for (const go of waiting) go();
    waiting = [];
  };
  return {
    get open() {
      return open;
    },
    get most() {
      return most;
    },
    // Starts a new count. Call it while no work is open.
    expect(count: number) {
      most = 0;
      expected = count;
    },
    async work(more?: () => unknown) {
      most = Math.max(most, ++open);
      if (open >= expected) release();
      else {
        limit ??= setTimeout(release, HOLD);
        await new Promise<void>((go) => waiting.push(go));
      }
      await pause(100);
      await more?.();
      open--;
    },
  };
}

// Waits for something the test expects. After ten seconds it goes on, and the
// test's own check then fails.
export async function waitUntil(ready: () => boolean) {
  const end = Date.now() + 10_000;
  while (!ready() && Date.now() < end) await pause(5);
}
