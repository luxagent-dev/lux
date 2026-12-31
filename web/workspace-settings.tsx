import { Sidebar } from "@cloudflare/kumo/components/sidebar";
import { NativeSelect, useMediaQuery } from "./ui.tsx";
import {
  PullRequestIcon,
  VerifyFixIcon,
  ScheduleIcon,
  NotificationsIcon,
  EditIcon,
  ArrowLeftIcon,
  PlusIcon,
} from "./icons.tsx";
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
  "automatic-fixes": AgentIcon,
  "code-checks": FilesIcon,
  "review-merge": PullRequestIcon,
  verification: VerifyFixIcon,
  triggers: ScheduleIcon,
  "fix-preferences": SettingsIcon,
  notifications: NotificationsIcon,
  profile: EditIcon,
  audit: HistoryIcon,
  policies: AdminIcon,
  "service-accounts": KeyIcon,
  connectors: ConnectionIcon,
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
import { useState, useRef, useLayoutEffect } from "react";
import { restoreSettings } from "./settings-detail";
import type { ReactNode } from "react";
import { SearchField } from "./uiarc/search-field/search-field";
import { canSwitchSettings } from "./use-unsaved-changes.ts";
import { navigate } from "./model.ts";
import type { WorkspaceSection } from "./model.ts";

import { SettingsPageContext } from "./ui.tsx";

export type WorkspaceSettingsSection = {
  id: WorkspaceSection | "usage";
  label: string;
  content?: ReactNode;
  /** The section renders its own heading row, with actions. */
  ownHeading?: boolean;
};

import { scoped } from "./settings-scope.tsx";
const terms: Record<string, string> = {
  general: "projects apps model defaults spending",
  connections:
    "github slack discord linear email integrations webhook deployment",
  "automatic-fixes": "severity type daily budget cost time draft limits",
  "code-checks": "scripts folders build tests",
  "review-merge": "pull requests revisions approvals",
  triggers: "schedules deployment",
  notifications: "alerts email slack discord",
  security: "sso directory",
  "provider-keys": "AI keys openai anthropic",
  profile: "name photo",
};

/** Settings for the selected workspace, one section at a time. */
export function WorkspaceSettingsPage({
  section,
  workspaceName,
  back,
  personalMenu,
  detail,
  sections,
  notice,
  more,
}: {
  section: WorkspaceSection;
  detail?: string;
  sections: WorkspaceSettingsSection[];
  workspaceName: string;
  back?: { href: string; label: string; index?: number };
  personalMenu?: ReactNode;
  /** What opens over the page instead of in it. */
  more: {
    label: string;
    early?: { onPointerEnter: () => void; onFocus: () => void };
    select: () => void;
  }[];
  /** Results and errors from the last action. */
  notice?: ReactNode;
}) {
  const [search, setSearch] = useState("");
  const current =
    sections.find(
      (item) => item.id === section && item.content !== undefined,
    ) ??
    sections.find(
      (item) => item.id === "general" && item.content !== undefined,
    ) ??
    // The first project-scoped page would replace the requested address.
    // Use the same landing page as the settings link for non-admin members.
    sections.find(
      (item) => item.id === "members" && item.content !== undefined,
    ) ??
    sections.find((item) => item.content !== undefined);
  const previous = useRef({ section, detail });
  useLayoutEffect(() => {
    const old = previous.current;
    previous.current = { section, detail };
    if (
      !detail &&
      old.detail &&
      section === old.section &&
      !scoped.has(section)
    )
      return restoreSettings(section, old.detail);
    if (!detail || scoped.has(section)) return;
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
  const desktop = useMediaQuery("(min-width: 900px)");
  const exit = (
    <a
      className="settings-exit"
      aria-label={`Back to ${back?.label || "Findings"}`}
      href={back?.href || "#findings"}
      onClick={(e) => {
        if (
          !back ||
          back.index === undefined ||
          e.button !== 0 ||
          e.metaKey ||
          e.ctrlKey ||
          e.shiftKey ||
          e.altKey
        )
          return;
        const at = window.navigation?.currentEntry?.index;
        if (
          at !== undefined &&
          at > back.index &&
          window.navigation
            ?.entries()
            .some(
              (entry) => entry.index === back.index && entry.url === back.href,
            )
        ) {
          e.preventDefault();
          history.go(back.index - at);
        }
      }}
    >
      <ArrowLeftIcon /> {desktop && <>Back to {back?.label || "Findings"}</>}
    </a>
  );
  const groups = [
    {
      label: "Workspace",
      ids: ["general", "usage", "members", "activity", "audit"],
    },
    {
      label: "Access and security",
      ids: [
        "security",
        "service-accounts",
        "policies",
        "agent-access",
        "api-tokens",
        "provider-keys",
        "credentials",
        "issue-access",
        "data",
      ],
    },
    {
      label: "Integrations",
      ids: ["connections", "issue-tracking", "connectors"],
    },
    {
      label: "Repository",
      ids: ["automatic-fixes", "code-checks", "review-merge", "verification"],
    },
    { label: "Agent", ids: ["triggers", "fix-preferences"] },
    { label: "Personal", ids: ["notifications", "profile"] },
  ];
  const selectedGroup = groups.find(
    (g) => current && g.ids.includes(current.id),
  );
  const scopeLabel =
    current?.id === "notifications" ? "Agent" : selectedGroup?.label;
  const destination = (id: string) =>
    "workspace/" +
    id +
    (detail && scoped.has(section) && scoped.has(id)
      ? "?detail=" + encodeURIComponent(detail)
      : "");
  const query = desktop ? search.trim().toLowerCase() : "";
  const matches = (value: string) =>
    query.split(/\s+/).every((word) => value.toLowerCase().includes(word));
  const visible = groups
    .map(({ label, ids }) => ({
      label,
      items: ids.flatMap((id) =>
        sections.filter(
          (item) =>
            item.id === id && matches([label, item.label, terms[id]].join(" ")),
        ),
      ),
      extras: more.filter(
        (item) =>
          (item.label === "Change password" ? "Personal" : "Workspace") ===
            label && matches(label + " " + item.label),
      ),
    }))
    .filter((group) => group.items.length || group.extras.length);
  return (
    <>
      {desktop && (
        <Sidebar className="lux-sidebar settings-sidebar">
          <Sidebar.Header>
            <div className="settings-search">
              {exit}
              <SearchField
                label="Search settings"
                hideLabel
                placeholder="Search settings"
                value={search}
                onValueChange={setSearch}
                onKeyDown={(event) => {
                  if (event.key === "Escape") setSearch("");
                  if (event.key === "Enter" && visible[0]?.items[0]) {
                    event.preventDefault();
                    navigate(destination(visible[0].items[0].id));
                    setSearch("");
                  }
                }}
              />
            </div>
          </Sidebar.Header>
          <Sidebar.Content>
            <nav
              className="workspace-settings-nav"
              aria-label="Workspace settings"
            >
              {!visible.length && (
                <p role="status" className="hint">
                  No matching settings
                </p>
              )}
              {visible.map(({ label, items, extras }) => (
                <Sidebar.Group key={label}>
                  <div className="settings-group-label">{label}</div>
                  <Sidebar.Menu>
                    {items.map((item) => (
                      <Sidebar.MenuButton
                        key={item.id}
                        href={"#" + destination(item.id)}
                        onClick={() => setSearch("")}
                        icon={symbols[item.id] ?? SettingsIcon}
                        active={item.id === current?.id}
                        aria-current={
                          item.id === current?.id ? "page" : undefined
                        }
                      >
                        {item.label}
                      </Sidebar.MenuButton>
                    ))}
                    {extras.map((item) => (
                      <Sidebar.MenuButton
                        key={item.label}
                        icon={PlusIcon}
                        {...item.early}
                        onClick={item.select}
                      >
                        {item.label}
                      </Sidebar.MenuButton>
                    ))}
                  </Sidebar.Menu>
                </Sidebar.Group>
              ))}
            </nav>
          </Sidebar.Content>
          <Sidebar.Footer>{personalMenu}</Sidebar.Footer>
        </Sidebar>
      )}
      <main className="app-main workspace-settings-page">
        {desktop && (
          <div className="settings-breadcrumb">
            Settings <span>/</span> {scopeLabel}{" "}
            {scopeLabel !== "Personal" && (
              <>
                {" "}
                <span>/</span> {workspaceName}
              </>
            )}
          </div>
        )}
        <div
          className="page-shell workspace-settings"
          data-issue-settings={issues || undefined}
        >
          {!desktop && (
            <nav
              className="workspace-settings-nav"
              aria-label="Workspace settings"
            >
              <div className="workspace-settings-name">{exit}</div>
              <NativeSelect
                aria-label="Settings page"
                value={current?.id}
                onChange={(event) => {
                  const id = event.currentTarget.value;
                  const extra = more.find((item) => item.label === id);
                  if (extra) extra.select();
                  else if (canSwitchSettings()) navigate(destination(id));
                }}
              >
                {visible.map(({ label, items, extras }) => (
                  <optgroup label={label} key={label}>
                    {items.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.label}
                      </option>
                    ))}
                    {extras.map((item) => (
                      <option key={item.label} value={item.label}>
                        {item.label}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </NativeSelect>
            </nav>
          )}
          <section
            className="workspace-settings-content"
            data-section={current?.id}
            key={current?.id}
            aria-labelledby="workspace-settings-title"
          >
            {!desktop && (
              <p className="hint settings-scope">
                {scopeLabel}
                {scopeLabel !== "Personal" && " / " + workspaceName}
              </p>
            )}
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
    </>
  );
}
