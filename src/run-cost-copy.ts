export const COST_LIMIT_LABEL = "Projected cost limit";
export const COST_LIMIT_NOTICE = "Final cost may exceed this limit.";

export function runDuration(minutes: number) {
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return [
    ...(hours ? [`${hours} ${hours === 1 ? "hour" : "hours"}`] : []),
    ...(remainder
      ? [`${remainder} ${remainder === 1 ? "minute" : "minutes"}`]
      : []),
  ].join(" ");
}
