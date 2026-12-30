// Waits for all of the work before it reports a failure, so nothing still runs,
// and everything that was created is known, when cleanup starts.
export async function allSettled<T>(work: Promise<T>[]) {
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
