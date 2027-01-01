import Kbd from "./uiarc/kbd/kbd";
import { ReadError, useRead } from "./read-error.tsx";
import { useCallback, useState } from "react";
import { useSidebar } from "@cloudflare/kumo/components/sidebar";
import type { ColorScheme } from "./theme-script.ts";
import { Button } from "./arc/button.tsx";
import { Menu } from "./arc/menu.tsx";
import { workspaceRoleLabels } from "../src/workspace-roles.ts";
import type { WorkspaceSummary } from "../src/workspace-inputs.ts";
import { navigate, type RequestFn } from "./model.ts";
import { DownIcon, PlusIcon } from "./icons.tsx";
import { rememberWorkspace, selectWorkspace } from "./workspace-selection.ts";
import { useClientReady } from "./ui.tsx";

export type WorkspaceList = {
  workspaces: WorkspaceSummary[];
  current: string;
  actor: string;
  profile?: import("../src/workspace-inputs.ts").PersonalProfile;
};

// The last known name, so the switcher keeps its label across reloads.
const LABEL_KEY = "lux-workspace-label";

// Like the history cache, the list belongs to the current workspace session.
// Another tab can change it without reloading this one.
export function useWorkspaceList(
  request: RequestFn,
  enabled: boolean,
  scope?: string,
) {
  const [list, setList] = useState<{ scope?: string; value: WorkspaceList }>();
  const load = useCallback(
    async (signal: AbortSignal) => {
      const loaded = await request<WorkspaceList>("/api/workspaces");
      if (signal.aborted) return;
      setList({ scope, value: loaded });
      const current = loaded.workspaces.find((w) => w.owner === loaded.current);
      if (current) sessionStorage.setItem(LABEL_KEY, workspaceName(current));
    },
    [request, scope],
  );
  const error = useRead(enabled ? load : undefined);
  return {
    list: enabled && list?.scope === scope ? list?.value : undefined,
    error,
    updateProfile: (profile: WorkspaceList["profile"]) =>
      setList((previous) =>
        previous?.scope === scope && previous
          ? { scope, value: { ...previous.value, profile } }
          : previous,
      ),
  };
}

export function workspaceName(
  workspace: Pick<WorkspaceSummary, "name" | "personal">,
) {
  return workspace.personal ? "Personal" : workspace.name;
}

export function WorkspaceTile({
  name,
  size = "small",
}: {
  name: string;
  size?: "small" | "large";
}) {
  return (
    <span
      className={`workspace-tile workspace-tile-${size}`}
      data-initial={name.trim().charAt(0).toUpperCase()}
      aria-hidden="true"
    />
  );
}

/** The workspace's one menu: how Lux looks, its settings, where else to go. */
export function WorkspaceMenu({
  list,
  error,
  accountEmail,
  operator,
  settings,
  theme,
  setTheme,
  changePassword,
  signOut,
}: {
  list?: WorkspaceList;
  error?: ReturnType<typeof useRead>;
  accountEmail?: string;
  operator?: boolean;
  /** The settings page this person's role opens first. */
  settings?: {
    label: string;
    early: { onPointerEnter: () => void; onFocus: () => void };
    open: () => void;
  };
  /** Read when the menu opens, so it is always the saved choice. */
  theme: () => ColorScheme | "system";
  setTheme: (theme: ColorScheme | "system") => void;
  changePassword?: () => void;
  signOut?: () => void;
}) {
  const {
    isMobile,
    open: expanded,
    toggleSidebar,
    setOpenMobile,
  } = useSidebar();
  const current = list?.workspaces.find((w) => w.owner === list.current);
  // The saved name exists only in the browser, so read it after hydration.
  const client = useClientReady();
  const stored = client ? sessionStorage.getItem(LABEL_KEY) : "";
  const label = current ? workspaceName(current) : stored || "Lux";
  return (
    <Menu>
      <Menu.Trigger
        render={
          <Button
            variant="ghost"
            className="workspace-switcher"
            aria-label={label}
            // Nothing can open it until the page handles clicks.
            disabled={!client}
          >
            <WorkspaceTile name={label} />
            <span className="workspace-switcher-name">{label}</span>
            <DownIcon size={14} />
          </Button>
        }
      />
      <Menu.Content className="workspace-switcher-menu">
        <Menu.Sub label="Preferences">
          <Menu.Group>
            <Menu.Label>Theme</Menu.Label>
            <Menu.RadioGroup
              value={client ? theme() : "system"}
              onValueChange={(value) =>
                setTheme(value as ColorScheme | "system")
              }
            >
              <Menu.RadioItem value="system">System</Menu.RadioItem>
              <Menu.RadioItem value="light">Light</Menu.RadioItem>
              <Menu.RadioItem value="dark">Dark</Menu.RadioItem>
            </Menu.RadioGroup>
          </Menu.Group>
          {isMobile && !changePassword ? null : <Menu.Separator />}
          {isMobile ? null : (
            <Menu.Item onClick={toggleSidebar} aria-keyshortcuts="[">
              {expanded ? "Collapse sidebar" : "Expand sidebar"}
              <Kbd listen size="sm" keys="[" />
            </Menu.Item>
          )}
          {changePassword ? (
            <Menu.Item onClick={changePassword}>Change password</Menu.Item>
          ) : null}
        </Menu.Sub>
        {settings ? (
          <Menu.Item
            {...settings.early}
            onClick={() => {
              if (isMobile) setOpenMobile(false);
              settings.open();
            }}
          >
            {settings.label}
          </Menu.Item>
        ) : null}
        {operator ? (
          <Menu.Item onClick={() => window.location.assign("/admin")}>
            Admin
          </Menu.Item>
        ) : null}
        {list || signOut ? <Menu.Separator /> : null}
        {error && <ReadError menu {...error} />}
        {list ? (
          <Menu.Sub label="Switch workspace">
            <Menu.Group>
              {accountEmail ? <Menu.Label>{accountEmail}</Menu.Label> : null}
              <Menu.RadioGroup
                value={list.current}
                onValueChange={(owner) => {
                  const next = list.workspaces.find((w) => w.owner === owner);
                  if (next && next.owner !== list.current)
                    selectWorkspace(next.owner, next.personal, {
                      slug: next.slug,
                    });
                }}
              >
                {list.workspaces.map((workspace) => (
                  <Menu.RadioItem
                    key={workspace.owner}
                    value={workspace.owner}
                    // Back can show a different workspace from the saved one.
                    // Choosing the checked item does not fire onValueChange.
                    onClick={() => {
                      if (workspace.owner === list.current)
                        rememberWorkspace(workspace.owner, workspace.personal);
                    }}
                    icon={<WorkspaceTile name={workspaceName(workspace)} />}
                  >
                    <span className="arc-item-text">
                      {workspaceName(workspace)}
                    </span>
                    <span className="arc-item-value">
                      {workspace.personal
                        ? "Only you"
                        : workspaceRoleLabels[
                            workspace.role as keyof typeof workspaceRoleLabels
                          ]}
                    </span>
                  </Menu.RadioItem>
                ))}
              </Menu.RadioGroup>
            </Menu.Group>
            <Menu.Separator />
            <Menu.Item
              icon={<PlusIcon className="workspace-add-icon" />}
              onClick={() => navigate("new-workspace")}
            >
              Create company workspace
            </Menu.Item>
          </Menu.Sub>
        ) : null}
        {signOut ? <Menu.Item onClick={signOut}>Log out</Menu.Item> : null}
      </Menu.Content>
    </Menu>
  );
}
