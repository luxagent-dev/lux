import type { Db } from "../demo/demo-store.ts";
import type { Screen, SampleState } from "./screens.ts";

export function prepareSample(db: Db, screen: Screen, state: SampleState) {
  const route = screen.route
    .replace("{agent}", db.agents.find((item) => item.name === "Checkout")!.id)
    .replace("{run}", db.runs[0]!.id)
    .replace(
      "{finding}",
      db.findings.find(
        (item) =>
          !item.duplicateOf && item.fingerprint === "checkout-saved-address",
      )!.id,
    );
  if (screen.id === "connect-github") {
    db.github.installations = [];
    db.github.rules = [];
  }
  if (state === "empty") {
    db.agents = [];
    db.runs = [];
    db.findings = [];
    db.evidence = [];
    db.events = [];
    db.coverage = [];
    db.reviews = [];
    db.notifications = [];
  }
  window.history.replaceState(
    null,
    "",
    `${location.pathname}${location.search}#${route}`,
  );
}
