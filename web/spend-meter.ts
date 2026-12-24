// How full a spend meter is.
export function spendMeterFill(spent: number, limit: number) {
  const percent =
    limit > 0 ? Math.min(100, (Math.max(0, spent) / limit) * 100) : 0;
  return {
    percent,
    level: percent >= 90 ? "high" : percent >= 50 ? "mid" : "low",
  };
}
