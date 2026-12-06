type Schedule = (work: () => Promise<void>) => void;

let schedule: Schedule | undefined;

// Route handlers supply Next's after(). Plain Node processes (workers, the
// Discord bot, scripts) supply nothing, so their work waits for the scheduler.
export function useAfterResponse(next: Schedule | undefined) {
  schedule = next;
}

// Run work once the current response is sent. Outside a request there is no
// response to wait for, and the scheduler's next tick does the work instead.
export function afterResponse(work: () => Promise<void>) {
  try {
    schedule?.(work);
  } catch {
    // after() throws outside a request scope; the scheduler covers this work.
  }
}
