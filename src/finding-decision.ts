// Any canceled state except duplicate means the team accepts the behavior.
export function isNotABugState(state: { key: string; category: string }) {
  return state.category === "canceled" && state.key !== "duplicate";
}
