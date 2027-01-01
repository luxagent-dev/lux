import type { TestContext } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { Client } from "pg";

// Turns of the event loop without a new question before the work counts as
// stopped. A busy machine makes a turn longer, not the number of turns larger.
const QUIET_TURNS = 20;

// Runs the work in steps. Each step lets the work go on until it can only wait
// for answers, sends every question it asked, and gives it all the answers at
// the same moment. So waits is the number of answers that had to come one after
// another, whatever the speed of this machine or of one answer. It follows only
// database work: a question asked after a slow web request, while others wait for
// their answers, can still land in a later step.
export async function queryWaits<T>(
  t: TestContext,
  work: () => Promise<T>,
): Promise<{ result: T; waits: number; statements: string[] }> {
  const statements: string[] = [];
  let waits = 0,
    connecting = 0,
    activity = 0,
    finished = false,
    held: (() => Promise<() => void>)[] = [];
  const { query, connect } = Client.prototype;

  // send asks the database. What it returns gives the answer to the work.
  const hold = (send: () => Promise<() => void>) => {
    activity++;
    held.push(send);
  };
  const mockedQuery = t.mock.method(Client.prototype, "query", function (
    this: Client,
    ...args: unknown[]
  ) {
    statements.push(
      String((args[0] as { text?: string })?.text ?? args[0]).replace(
        /\s+/g,
        " ",
      ),
    );
    const callback = args.at(-1);
    if (typeof callback === "function") {
      hold(
        () =>
          new Promise((arrived) =>
            Reflect.apply(query, this, [
              ...args.slice(0, -1),
              (...answer: unknown[]) => arrived(() => callback(...answer)),
            ]),
          ),
      );
      return;
    }
    return new Promise((resolve, reject) =>
      hold(() =>
        (Reflect.apply(query, this, args) as Promise<unknown>).then(
          (answer) => () => resolve(answer),
          (error) => () => reject(error),
        ),
      ),
    );
  } as unknown as typeof query);
  // A question can need a new connection first. It belongs to this step too.
  const mockedConnect = t.mock.method(Client.prototype, "connect", function (
    this: Client,
    callback?: (error: Error) => void,
  ) {
    connecting++;
    const done = () => {
      connecting--;
      activity++;
    };
    if (callback)
      return Reflect.apply(connect, this, [
        (error: Error) => {
          done();
          callback(error);
        },
      ]);
    return (Reflect.apply(connect, this, []) as Promise<void>).finally(done);
  } as unknown as typeof connect);

  const quiet = async () => {
    for (let turns = 0, seen = activity; turns < QUIET_TURNS; turns++) {
      await turn();
      if (connecting || seen !== activity) turns = -1;
      seen = activity;
    }
  };
  const answer = async () => {
    // Questions that the work left behind still get their answers.
    while (!finished || held.length) {
      await quiet();
      if (!held.length) continue;
      waits++;
      const sent = held;
      held = [];
      const answers = await Promise.all(sent.map((send) => send()));
      for (const deliver of answers) deliver();
    }
  };
  try {
    const answering = answer();
    try {
      const result = await work();
      return { result, waits, statements };
    } finally {
      finished = true;
      await answering;
    }
  } finally {
    mockedQuery.mock.restore();
    mockedConnect.mock.restore();
  }
}
