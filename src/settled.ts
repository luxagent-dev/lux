// Waits for all of the work before it reports a failure, so nothing still runs,
// and everything that was created is known, when cleanup starts.
// The first failure in the list counts, whichever came first.
export async function allSettled<T extends readonly unknown[]>(work: {
  [K in keyof T]: Promise<T[K]>;
}): Promise<T>;
export async function allSettled(work: readonly Promise<unknown>[]) {
  const results = await Promise.allSettled(work);
  return results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

// Does the work for each item, eight at a time. After a failure it finishes the
// group that was started, and starts no other.
export async function eachTogether<T>(
  items: readonly T[],
  work: (item: T) => Promise<unknown>,
) {
  for (let offset = 0; offset < items.length; offset += 8)
    await allSettled(items.slice(offset, offset + 8).map(work));
}

// Claims items one after another, so each claim sees the earlier ones, and works
// on several at once. Items of one group never run at the same time: claim
// gets the groups that are at work and must skip them. After a failure nothing
// new starts, and it ends only after all the work it started has ended.
export async function claimTogether<T>(
  limit: number,
  claim: (busy: string[]) => Promise<T | undefined>,
  work: (item: T) => Promise<unknown>,
  { group, atOnce = 8 }: { group?: (item: T) => string; atOnce?: number } = {},
) {
  const started: Promise<unknown>[] = [];
  const running = new Map<Promise<void>, string>();
  let failed = false;
  try {
    while (started.length < limit && !failed) {
      if (running.size >= atOnce) await Promise.race(running.keys());
      // One of them may have failed meanwhile.
      if (failed) break;
      const busy = group ? [...running.values()] : [];
      const item = await claim(busy);
      if (item !== undefined) {
        const job = work(item);
        const settle = async () => {
          const [result] = await Promise.allSettled([job]);
          if (result.status === "rejected") failed = true;
          running.delete(done);
        };
        const done = settle();
        started.push(job);
        running.set(done, group?.(item) ?? "");
      } else if (!busy.length) break;
      // A skipped group may have more, so wait until one is free.
      else if (running.size === busy.length) await Promise.race(running.keys());
    }
  } finally {
    await allSettled(started);
  }
}

// Works on rows of three accounts at once until the deadline. Rows of one
// account would only wait for its lock, so they go one after another, and three
// leaves database connections for other work.
export async function eachOwnerTogether<T extends { owner: string }>(
  rows: readonly T[],
  deadline: number,
  work: (row: T) => Promise<unknown>,
) {
  const waiting = [...rows];
  await claimTogether(
    rows.length,
    async (busy) => {
      if (Date.now() >= deadline) return;
      const next = waiting.findIndex((row) => !busy.includes(row.owner));
      return next < 0 ? undefined : waiting.splice(next, 1)[0];
    },
    work,
    { group: (row) => row.owner, atOnce: 3 },
  );
}
