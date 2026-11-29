// Conservative full-utilization estimate for iad1: $0.128/vCPU-hour plus
// 2 GB at $0.0212/GB-hour. Actual idle CPU is cheaper; no snapshots are kept.
export const MANAGED_BROWSER_PRICE = {
  region: "google",
  size: "vercel-1vcpu-2gb",
  version: "vercel-iad1-full-cpu-2026-11-28",
  nanos: 47334,
} as const;
