// What one person searched for in one workspace, kept in this browser only.
// Logging out removes everyone's.
const PREFIX = "lux-searches:";
const KEPT = 8;

export function recentSearches(scope: string): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem(PREFIX + scope) || "[]");
    if (Array.isArray(saved))
      return saved.filter((item) => typeof item === "string").slice(0, KEPT);
  } catch {
    // Blocked or damaged storage: nothing recent to show.
  }
  return [];
}

export function saveSearch(scope: string, query: string) {
  const next = [
    query,
    ...recentSearches(scope).filter(
      (item) => item.toLowerCase() !== query.toLowerCase(),
    ),
  ].slice(0, KEPT);
  try {
    localStorage.setItem(PREFIX + scope, JSON.stringify(next));
  } catch {
    // Searching still works; it is only not remembered.
  }
}

export function clearSearches(scope: string) {
  try {
    localStorage.removeItem(PREFIX + scope);
  } catch {
    // Nothing was saved.
  }
}

export function forgetSearches() {
  try {
    for (const key of Object.keys(localStorage))
      if (key.startsWith(PREFIX)) localStorage.removeItem(key);
  } catch {
    // Nothing was saved.
  }
}
