export const COST_LIMIT_LABEL = "Projected cost limit";
export const COST_LIMIT_FIELD = `${COST_LIMIT_LABEL} (USD)`;
/** For a form whose help text explains when a run stops. */
export const COST_LIMIT_SHORT_FIELD = "Cost limit (USD)";
export const TIME_LIMIT_FIELD = "Time limit (minutes)";
export const COST_LIMIT_STOP = "Lux stops the run at this cost.";
export const COST_LIMIT_OVERAGE = "Late usage can add more.";
export const COST_LIMIT_NOTICE = `${COST_LIMIT_STOP} ${COST_LIMIT_OVERAGE}`;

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
