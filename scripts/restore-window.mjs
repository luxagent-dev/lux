// Each release records a restore point before migrating. Neon can only restore
// within its history window, so a short window makes that point useless once a
// problem takes longer than the window to notice.
const requiredHours = 7 * 24;

/** @param {Record<string, string | undefined>} env */
export async function checkRestoreWindow(
  env = process.env,
  request = fetch,
  warn = console.error,
) {
  const { NEON_API_KEY: key, NEON_PROJECT_ID: project } = env;
  if (!key || !project) {
    warn(
      "::warning::Neon's restore window was not checked. Add the NEON_API_KEY secret and NEON_PROJECT_ID variable to the Production environment to check it before each migration.",
    );
    return { checked: false };
  }
  if (!/^[a-z0-9-]+$/.test(project))
    throw new Error("NEON_PROJECT_ID is not a Neon project ID.");
  const response = await request(
    `https://console.neon.tech/api/v2/projects/${project}`,
    {
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      signal: AbortSignal.timeout(10000),
      redirect: "error",
    },
  );
  if (!response.ok)
    throw new Error(`Neon project lookup failed (${response.status}).`);
  const seconds = (await response.json())?.project?.history_retention_seconds;
  if (!Number.isInteger(seconds) || seconds < 0)
    throw new Error("Neon did not report the project's restore window.");
  const hours = Math.floor(seconds / 3600);
  if (hours < requiredHours)
    throw new Error(
      `Neon can only restore ${hours} hours back. Each release needs at least ${requiredHours} hours (7 days) so its restore point stays usable. Raise the project's history window in Neon, then retry.`,
    );
  return { checked: true, hours, requiredHours };
}
