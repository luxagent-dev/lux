import { Readout } from "./uiarc/animated-counter/animated-counter";
import { useEffect, useRef, useState } from "react";
import { Button } from "./arc/button.tsx";
import type { Finding } from "../src/domain.ts";
import { DownIcon, NextIcon, PreviousIcon, UpIcon } from "./icons.tsx";
import { ControlTooltip } from "./ui.tsx";
import { ExternalLink, urlLabel, webUrl } from "./finding-links.tsx";
import { findingHref } from "./finding-address.ts";
import {
  FINDING_VIEW_SAVED,
  findingListHref,
  savedFindingView,
  updateFindingView,
  type SavedFindingView,
} from "./finding-view-memory.ts";
import { FINDINGS_PAGE } from "./finding-list-page.ts";
import { pageKey } from "./page-keys.ts";
import type { RequestFn } from "./model.ts";

/** The open finding's header: where it is, and its place in the list. */
export function FindingCrumbs({
  id,
  back,
  finding,
  beside = false,
  origin,
  request,
  notify,
}: {
  id: string;
  /** The page it was opened from; the list, unless a run or agent led here. */
  back: { href: string; label: string; previous?: boolean };
  /** The list is on screen too, so nothing here has to lead back to it. */
  beside?: boolean;
  /** Unknown until the finding has loaded. */
  finding?: Pick<Finding, "surface" | "code" | "sourceCode"> & {
    projectName?: string;
  };
  /** The project's address, for a surface saved as a path. */
  origin?: string;
  request: RequestFn;
  notify: (message: string) => void;
}) {
  const url = finding && webUrl(finding.surface, origin);
  const area =
    finding?.sourceCode?.[0]?.path ??
    (url
      ? url.pathname === "/"
        ? url.host
        : url.pathname
      : finding?.surface.split(/[?#]/)[0]);
  const project =
    finding?.projectName !== url?.host ? finding?.projectName : undefined;
  const listBeside = beside && back.label === "Findings";
  const leave = useRef(back);
  leave.current = back;
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !pageKey(event)) return;
      event.preventDefault();
      // The list is the page before this one, so its history stays short.
      if (leave.current.previous) window.history.back();
      else
        window.location.hash =
          leave.current.label === "Findings"
            ? findingListHref()
            : leave.current.href;
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, []);
  return (
    <header className="finding-bar">
      <nav className="finding-crumbs" aria-label="Breadcrumb">
        {listBeside ? null : (
          <a className="finding-crumb-back" href={back.href}>
            <PreviousIcon className="finding-crumb-arrow" />
            {back.label}
          </a>
        )}
        {project ? (
          <>
            {listBeside ? null : (
              <NextIcon size={13} className="finding-crumb-step" />
            )}
            <span className="finding-crumb-project">{project}</span>
          </>
        ) : null}
        {area ? (
          <>
            {listBeside && !project ? null : (
              <NextIcon size={13} className="finding-crumb-step" />
            )}
            <span
              className="finding-crumb-area"
              title={url ? urlLabel(url) : area}
            >
              {url ? <ExternalLink href={url.href}>{area}</ExternalLink> : area}
            </span>
          </>
        ) : null}
        {finding?.code ? (
          <span className="finding-crumb-code">{finding.code}</span>
        ) : null}
      </nav>
      <FindingSteps id={id} keys={!beside} request={request} notify={notify} />
    </header>
  );
}

// "2 of 7", and the findings before and after it, in the order the list had
// when it was left. Nothing to step through without a list.
function FindingSteps({
  id,
  keys: ownKeys,
  request,
  notify,
}: {
  id: string;
  /** J and K step here, unless a list beside the finding has them. */
  keys: boolean;
  request: RequestFn;
  notify: (message: string) => void;
}) {
  const [view, setView] = useState<SavedFindingView | undefined>(
    savedFindingView,
  );
  // The list beside it can change, and can move to a page without this finding.
  useEffect(() => {
    const read = () => {
      const saved = savedFindingView();
      if (saved?.ids.includes(id)) setView(saved);
    };
    read();
    window.addEventListener(FINDING_VIEW_SAVED, read);
    return () => window.removeEventListener(FINDING_VIEW_SAVED, read);
  }, [id]);
  const [busy, setBusy] = useState(false);
  const index = view ? view.ids.indexOf(id) : -1;
  // Back returns to the row of the finding on screen, on the page it is on.
  useEffect(() => {
    if (!view || index < 0) return;
    const page = Math.floor((view.start + index) / FINDINGS_PAGE) + 1;
    if (view.selected !== id || view.page !== page)
      updateFindingView({ selected: id, page });
  }, [view, id, index]);
  const place = view ? view.start + index + 1 : 0;
  const total = view ? Math.max(view.total, view.start + view.ids.length) : 0;
  const step = async (by: 1 | -1) => {
    if (!view || index < 0 || busy) return;
    if (by < 0 ? place <= 1 : place >= total) return;
    let list = view;
    let next = list.ids[index + by];
    if (!next) {
      setBusy(true);
      try {
        const { extendFindingView } = await import("./finding-list-pages.ts");
        list = await extendFindingView(
          view,
          by > 0 ? "after" : "before",
          request,
        );
        next = list.ids[list.ids.indexOf(id) + by];
      } catch (cause) {
        notify(
          cause instanceof Error
            ? cause.message
            : "Could not load the next finding.",
        );
      } finally {
        setBusy(false);
      }
      if (!next) return;
      updateFindingView({
        ids: list.ids,
        start: list.start,
        total: list.total,
      });
      setView(list);
    }
    // One entry in the history for the whole walk, so Back is the list.
    window.location.replace(findingHref(next));
  };
  const latest = useRef(step);
  latest.current = step;
  useEffect(() => {
    if (!ownKeys) return;
    const keys = (event: KeyboardEvent) => {
      const by = ({ j: 1, k: -1 } as const)[event.key as "j" | "k"];
      if (!by || event.shiftKey || !pageKey(event)) return;
      event.preventDefault();
      void latest.current(by);
    };
    document.addEventListener("keydown", keys);
    return () => document.removeEventListener("keydown", keys);
  }, [ownKeys]);
  if (!view || index < 0) return null;
  return (
    <div
      className="finding-steps"
      role="group"
      aria-label="Findings in this list"
    >
      <span className="finding-place">
        <Readout value={place} /> of <Readout value={total} />
      </span>
      <ControlTooltip label="Previous finding" portal placement="below">
        <Button
          variant="ghost"
          shape="square"
          className="frame-action"
          aria-label="Previous finding"
          aria-keyshortcuts={ownKeys ? "k" : undefined}
          disabled={place <= 1}
          icon={<UpIcon size={17} />}
          onClick={() => void step(-1)}
        />
      </ControlTooltip>
      <ControlTooltip label="Next finding" portal placement="below">
        <Button
          variant="ghost"
          shape="square"
          className="frame-action"
          aria-label="Next finding"
          aria-keyshortcuts={ownKeys ? "j" : undefined}
          disabled={place >= total}
          icon={<DownIcon size={17} />}
          onClick={() => void step(1)}
        />
      </ControlTooltip>
    </div>
  );
}
