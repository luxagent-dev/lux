// Clerk's browser client keeps the sign-in and refreshes a short-lived token
// cookie on a timer. Browsers pause that timer in background tabs, so a
// request can carry an expired token while the sign-in is still valid.
// Asking Clerk for a fresh token also rewrites the cookie.
type ClerkSession = {
  getToken(options: { skipCache: boolean }): Promise<string | null>;
};

const RENEWAL_TIMEOUT_MS = 10_000;
let pending: Promise<boolean> | undefined;

// Resolves true when Clerk issued a fresh token. Concurrent callers share one
// renewal. A missing, signed-out, failing, or silent Clerk resolves false.
export function renewSession(): Promise<boolean> {
  const session = (
    window as unknown as { Clerk?: { session?: ClerkSession | null } }
  ).Clerk?.session;
  if (!session) return Promise.resolve(false);
  pending ??= new Promise<boolean>((resolve) => {
    const timer = window.setTimeout(() => resolve(false), RENEWAL_TIMEOUT_MS);
    Promise.resolve()
      .then(() => session.getToken({ skipCache: true }))
      .then(
        (token) => resolve(Boolean(token)),
        () => resolve(false),
      )
      .finally(() => window.clearTimeout(timer));
  }).finally(() => {
    pending = undefined;
  });
  return pending;
}
