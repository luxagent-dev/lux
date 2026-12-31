import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import type { Route } from "./model.ts";
import { savedFindingView } from "./finding-view-memory.ts";

type Position = {
  disclosures?: Record<string, boolean>;
  top: number;
  findingId?: string;
  focusId?: string;
  agentId?: string;
  tab?: string;
};
const key = (route: Route) => JSON.stringify(route);

export function useWorkspaceNavigation(
  route: Route,
  ready: boolean,
  runTab: string,
) {
  const positions = useRef(new Map<string, Position>());
  const origins = useRef(new Map<string, Route>());
  const started = useRef(false);
  const current = useRef({ route, runTab });
  current.current = { route, runTab };
  const pending = useRef<{ key: string; position: Position } | undefined>(
    undefined,
  );
  useEffect(() => {
    const previous = history.scrollRestoration;
    history.scrollRestoration = "manual";
    return () => {
      history.scrollRestoration = previous;
    };
  }, []);
  const rememberRoute = useCallback((next: Route) => {
    const previous = current.current;
    const initial = !started.current;
    started.current = true;
    if (key(previous.route) === key(next)) return;
    if (!initial && next.name === "finding") {
      const origin =
        previous.route.name === "finding"
          ? origins.current.get(key(previous.route))
          : previous.route;
      origins.current.delete(key(next));
      if (origin) origins.current.set(key(next), origin);
      if (origins.current.size > 20)
        origins.current.delete(origins.current.keys().next().value!);
    }
    const selected = document.querySelector<HTMLAnchorElement>(
      // On a phone the first finding is current before anyone opens it.
      ".run-findings-workspace[data-open] .run-finding-option[aria-current=true]",
    );
    const active =
      document.activeElement?.closest<HTMLElement>("[data-finding-id]");
    const disclosures = Object.fromEntries(
      [...document.querySelectorAll<HTMLElement>("[data-run-disclosure]")].map(
        (element) => [
          element.dataset.runDisclosure!,
          element
            .querySelector("button[aria-expanded]")
            ?.getAttribute("aria-expanded") === "true",
        ],
      ),
    );
    const position: Position = {
      top: window.scrollY,
      disclosures,
      findingId: selected?.dataset.findingId,
      focusId: active?.dataset.findingId,
      agentId:
        document.activeElement?.closest<HTMLElement>("[data-agent-id]")?.dataset
          .agentId,
      tab:
        previous.route.name === "run" || previous.route.name === "agent"
          ? previous.runTab
          : undefined,
    };
    positions.current.delete(key(previous.route));
    positions.current.set(key(previous.route), position);
    if (positions.current.size > 20)
      positions.current.delete(positions.current.keys().next().value!);
    const saved = positions.current.get(key(next)) || { top: 0 };
    pending.current = { key: key(next), position: saved };
    return saved;
  }, []);
  useLayoutEffect(() => {
    if (!ready || pending.current?.key !== key(route)) return;
    const saved = pending.current.position;
    const restore = () => {
      if (pending.current?.key !== key(route)) return true;
      if (
        ["findings", "search"].includes(route.name) &&
        !document.querySelector("[data-inbox-ready]")
      )
        return false;
      if (route.name === "agents" && saved.agentId) {
        const link = document.querySelector<HTMLElement>(
          `[data-agent-id="${CSS.escape(saved.agentId)}"]`,
        );
        if (!link && document.querySelector('[aria-label="Loading agents"]'))
          return false;
        link?.focus({ preventScroll: true });
      }
      // The row last on screen: stepping between findings moves it.
      const focusId =
        (route.name === "findings" && savedFindingView()?.selected) ||
        saved.focusId;
      if (focusId) {
        const link = [
          ...document.querySelectorAll<HTMLAnchorElement>(
            ".finding-review-link, .run-finding-option, .finding-list-title a",
          ),
        ].find(
          (element) =>
            element.offsetParent !== null &&
            element.closest<HTMLElement>("[data-finding-id]")?.dataset
              .findingId === focusId,
        );
        link?.focus({ preventScroll: true });
      }
      window.scrollTo({ top: saved.top, behavior: "instant" });
      pending.current = undefined;
      return true;
    };
    if (restore()) return;
    const observer = new MutationObserver(() => {
      if (restore()) observer.disconnect();
    });
    observer.observe(document.querySelector(".app-main") || document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-inbox-ready"],
    });
    return () => observer.disconnect();
  }, [ready, route]);
  return {
    rememberRoute,
    origin: origins.current.get(key(route)),
    returnFindingId: positions.current.get(key(route))?.findingId || "",
    returnDisclosures: positions.current.get(key(route))?.disclosures,
  };
}
