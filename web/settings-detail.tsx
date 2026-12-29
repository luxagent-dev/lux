import { useEffect, useState, type ReactNode } from "react";
import { navigate, type RequestFn, type State } from "./model";
import { dashboardAddress } from "./address";
import { PreviousIcon } from "./icons";
import Button from "./uiarc/button/button";
import Skeleton from "./uiarc/skeleton/skeleton";
import { motion, useReducedMotion } from "motion/react";
import { motionTokensV2 } from "./uiarc/lib/motion-tokens";

const returns = new Map<string, { scroll: number; idx: number }>();
export function openDetail(section: string, detail: string) {
  const address =
    "workspace/" + section + "?detail=" + encodeURIComponent(detail);
  returns.clear();
  returns.set(address, {
    scroll: window.scrollY,
    idx: window.navigation?.currentEntry?.index ?? -2,
  });
  navigate(address);
}
export function backToList(section: string) {
  const pos = returns.get(dashboardAddress().slice(1));
  if (pos && window.navigation?.currentEntry?.index === pos.idx + 1)
    history.back();
  else navigate("workspace/" + section);
}
export const detailId = () =>
  typeof location === "undefined"
    ? ""
    : (new URLSearchParams(dashboardAddress().split("?")[1]).get("detail") ??
      "");
export function restoreSettings(section: string, detail: string) {
  let cancelled = false;
  const entry = returns.get(
    "workspace/" + section + "?detail=" + encodeURIComponent(detail),
  );
  let n = 0;
  function restore() {
    if (cancelled || n++ > 90) return;
    const el = document.querySelector<HTMLElement>(
      '[data-return="' + CSS.escape(detail) + '"]',
    );
    if (!el) {
      requestAnimationFrame(restore);
      return;
    }
    if (entry) window.scrollTo({ top: entry.scroll, behavior: "instant" });
    el.focus({ preventScroll: true });
    if (
      el.getBoundingClientRect().top < 108 ||
      el.getBoundingClientRect().bottom > innerHeight - 65
    )
      el.scrollIntoView({ block: "center" });
  }
  requestAnimationFrame(restore);
  return () => {
    cancelled = true;
  };
}
export function ProjectDetail({
  id,
  request,
  render,
}: {
  id: string;
  request: RequestFn;
  render: (project: State["projects"][number]) => ReactNode;
}) {
  const [project, setProject] = useState<State["projects"][number]>();
  const [error, setError] = useState(false);
  useEffect(() => {
    let live = true;
    request<State["projects"][number]>(
      "/api/projects/" + encodeURIComponent(id),
    ).then(
      (p) => {
        if (live) setProject(p);
      },
      () => {
        if (live) setError(true);
      },
    );
    return () => {
      live = false;
    };
  }, [id, request]);
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        className="project-return"
        onClick={() => backToList("general")}
      >
        <PreviousIcon /> Projects
      </Button>
      <h1 id="workspace-settings-title">{project?.name ?? "Project"}</h1>
      {error ? (
        <p role="alert">Couldn’t open this project.</p>
      ) : project ? (
        render(project)
      ) : (
        <Skeleton lines={3} />
      )}
    </>
  );
}
export function SettingsIndicator() {
  if (useReducedMotion()) return null;
  return (
    <motion.span
      aria-hidden
      className="settings-indicator"
      layoutId="workspace-section"
      transition={motionTokensV2.spring.morph}
    />
  );
}
