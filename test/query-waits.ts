import type { TestContext } from "node:test";
import { Client } from "pg";

// Runs the work while each database question waits a moment, and answers every
// question that is waiting at once. So waits is how many times the work had to
// stop for answers, whatever the speed of this machine.
export async function queryWaits<T>(
  t: TestContext,
  work: () => Promise<T>,
  // Long enough for questions asked together to arrive together. A test that
  // only counts questions can use less.
  pause = 40,
): Promise<{ result: T; waits: number; statements: string[] }> {
  const statements: string[] = [];
  let waits = 0,
    held: (() => void)[] = [];
  const hold = () =>
    new Promise<void>((resolve) => {
      held.push(resolve);
      if (held.length > 1) return;
      setTimeout(() => {
        waits++;
        const ready = held;
        held = [];
        for (const answer of ready) answer();
      }, pause);
    });
  const query = Client.prototype.query;
  const mocked = t.mock.method(Client.prototype, "query", async function (
    this: Client,
    ...args: unknown[]
  ) {
    statements.push(
      String((args[0] as { text?: string })?.text ?? args[0]).replace(
        /\s+/g,
        " ",
      ),
    );
    await hold();
    return Reflect.apply(query, this, args);
  } as unknown as typeof query);
  try {
    const result = await work();
    return { result, waits, statements };
  } finally {
    mocked.mock.restore();
  }
}
