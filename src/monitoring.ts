// A heartbeat proves that authenticated reconciliation returned. It does not
// certify that every run or external resource has finished cleanup.
export async function reportCronHeartbeat(
  endpoint = process.env.LUX_CRON_HEARTBEAT_URL,
) {
  if (!endpoint) return "disabled" as const;
  try {
    const url = new URL(endpoint);
    const local =
      url.protocol === "http:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if ((url.protocol !== "https:" && !local) || url.username || url.password)
      return "invalid" as const;
    const response = await fetch(url, {
      method: "GET",
      signal: AbortSignal.timeout(1500),
      redirect: "error",
    });
    await response.body?.cancel();
    return response.ok ? ("sent" as const) : ("failed" as const);
  } catch {
    return "failed" as const;
  }
}
