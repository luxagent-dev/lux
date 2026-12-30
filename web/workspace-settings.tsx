import { DeferredContent } from "./deferred";
import { Pending, Placeholder } from "./loading";
import {
  AgentIcon,
  AdminIcon,
  BugIcon,
  SettingsIcon,
  TokenIcon,
  HistoryIcon,
  ConnectionIcon,
  KeyIcon,
  UserPlusIcon,
  BillingIcon,
  FilesIcon,
} from "./icons";
const symbols: Record<string, typeof SettingsIcon> = {
  general: SettingsIcon,
  "issue-tracking": BugIcon,
  "issue-access": TokenIcon,
  connections: ConnectionIcon,
  "agent-access": AgentIcon,
  "api-tokens": TokenIcon,
  "provider-keys": KeyIcon,
  credentials: KeyIcon,
  activity: HistoryIcon,
  usage: BillingIcon,
  members: UserPlusIcon,
  security: AdminIcon,
  data: FilesIcon,
};
import { useRef, useLayoutEffect } from "react";
import { SettingsIndicator, restoreSettings } from "./settings-detail";
import type { ReactNode } from "react";
import { Button } from "./arc/button.tsx";
import type { WorkspaceSection } from "./model.ts";

import { SettingsPageContext } from "./ui.tsx";

export type WorkspaceSettingsSection = {
  id: WorkspaceSection | "usage";
  label: string;
  content?: ReactNode;
  /** The section renders its own heading row, with actions. */
  ownHeading?: boolean;
};

/** Settings for the selected workspace, one section at a time. */
export function WorkspaceSettingsPage({
  section,
  detail,
  sections,
  notice,
  more,
}: {
  section: WorkspaceSection;
  detail?: string;
  sections: WorkspaceSettingsSection[];
  workspaceName: string;
  /** What opens over the page instead of in it. */
  more: {
    label: string;
    early?: { onPointerEnter: () => void; onFocus: () => void };
    select: () => void;
  }[];
  /** Results and errors from the last action. */
  notice?: ReactNode;
}) {
  const current =
    sections.find(
      (item) => item.id === section && item.content !== undefined,
    ) ?? sections.find((item) => item.content !== undefined);
  const previous = useRef({ section, detail });
  useLayoutEffect(() => {
    const old = previous.current;
    previous.current = { section, detail };
    if (!detail && old.detail && section === old.section)
      return restoreSettings(section, old.detail);
    if (!detail) return;
    const focus = () => {
      const el = document.querySelector<HTMLElement>(
        ".workspace-settings-content h1,.workspace-settings-content .connections-back",
      );
      if (!el) return false;
      el.tabIndex = -1;
      el.focus({ preventScroll: true });
      return true;
    };
    if (focus()) return;
    const obs = new MutationObserver(() => {
      if (focus()) obs.disconnect();
    });
    obs.observe(document.body, { childList: true, subtree: true });
    return () => obs.disconnect();
  }, [section, detail]);
  const issues =
    current?.id === "issue-tracking" || current?.id === "issue-access";
  return (
    <main className="app-main workspace-settings-page">
      <div
        className="page-shell workspace-settings"
        data-issue-settings={issues || undefined}
      >
        <nav className="workspace-settings-nav" aria-label="Workspace settings">
          <div className="workspace-settings-name">Settings</div>
          <div className="arc-sections">
            {sections.map((item) => (
              <a
                key={item.id}
                ref={(el) => {
                  if (
                    el &&
                    item.id === current?.id &&
                    el.parentElement &&
                    el.parentElement.scrollWidth > el.parentElement.clientWidth
                  ) {
                    const list = el.parentElement;
                    if (
                      el.offsetLeft < list.scrollLeft ||
                      el.offsetLeft + el.offsetWidth >
                        list.scrollLeft + list.clientWidth
                    )
                      list.scrollLeft = Math.max(0, el.offsetLeft - 12);
                  }
                }}
                href={`#workspace/${item.id}`}
                aria-current={item.id === current?.id ? "page" : undefined}
              >
                {current?.id === item.id && <SettingsIndicator />}
                {(() => {
                  const Mark = symbols[item.id] ?? SettingsIcon;
                  return <Mark aria-hidden size={16} />;
                })()}
                {item.label}
              </a>
            ))}
          </div>
          {more.length ? (
            <div className="workspace-settings-more">
              {more.map((item) => (
                <Button
                  key={item.label}
                  variant="ghost"
                  {...item.early}
                  onClick={item.select}
                >
                  {item.label}
                </Button>
              ))}
            </div>
          ) : null}
        </nav>
        <section
          className="workspace-settings-content"
          data-section={current?.id}
          key={current?.id}
          aria-labelledby="workspace-settings-title"
        >
          {notice}
          {current?.ownHeading ? null : (
            <h1 id="workspace-settings-title">{current?.label}</h1>
          )}
          <SettingsPageContext.Provider value>
            <DeferredContent
              placeholder={
                <Pending label={`Loading ${current?.label}`}>
                  <Placeholder width="64%" />
                  <Placeholder width="42%" />
                </Pending>
              }
            >
              {current?.content}
            </DeferredContent>
          </SettingsPageContext.Provider>
        </section>
      </div>
    </main>
  );
}
