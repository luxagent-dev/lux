import { useEffect, useState } from "react";
import { Button } from "./arc/button.tsx";
import { Menu } from "./arc/menu.tsx";
import { workspaceRoleLabels } from "../src/workspace-roles.ts";
import type { WorkspaceSummary } from "../src/workspace-inputs.ts";
import { navigate, type RequestFn } from "./model.ts";
import { PlusIcon, SettingsIcon, UpDownIcon, UserPlusIcon } from "./icons.tsx";
import { selectWorkspace } from "./workspace-selection.ts";
import { useClientReady } from "./ui.tsx";

export type WorkspaceList = {
  workspaces: WorkspaceSummary[];
  current: string;
  actor: string;
};

// The last known name, so the switcher keeps its label across reloads.
const LABEL_KEY = "lux-workspace-label";

export function useWorkspaceList(request: RequestFn, enabled: boolean) {
  const [list, setList] = useState<WorkspaceList>();
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    void request<WorkspaceList>("/api/workspaces")
      .then((loaded) => {
        if (!live) return;
        setList(loaded);
        const current = loaded.workspaces.find(
          (w) => w.owner === loaded.current,
        );
        if (current) sessionStorage.setItem(LABEL_KEY, workspaceName(current));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [request, enabled]);
  return list;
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

/** Shows the current workspace and moves between workspaces. */
export function WorkspaceSwitcher({
  list,
  accountEmail,
  align = "start",
}: {
  list?: WorkspaceList;
  accountEmail?: string;
  align?: "start" | "end";
}) {
  const current = list?.workspaces.find((w) => w.owner === list.current);
  // The saved name exists only in the browser, so read it after hydration.
  const client = useClientReady();
  const stored = client ? sessionStorage.getItem(LABEL_KEY) || "" : "";
  const label = current ? workspaceName(current) : stored;
  const company = current && !current.personal;
  const go = (path: string) => navigate(path);
  // Nothing to name yet: the list has not loaded and no name was saved.
  if (!label) return null;
  return (
    <Menu>
      <Menu.Trigger
        render={
          <Button variant="ghost" className="workspace-switcher">
            <WorkspaceTile name={label} />
            <span className="workspace-switcher-name">{label}</span>
            <UpDownIcon size={14} />
          </Button>
        }
      />
      <Menu.Content align={align} className="workspace-switcher-menu">
        {accountEmail ? (
          <div className="workspace-switcher-account">{accountEmail}</div>
        ) : null}
        <Menu.RadioGroup
          value={list?.current}
          onValueChange={(owner) => {
            const next = list?.workspaces.find((w) => w.owner === owner);
            if (next && next.owner !== list?.current)
              selectWorkspace(next.owner, next.personal);
          }}
        >
          {list?.workspaces.map((workspace) => (
            <Menu.RadioItem
              key={workspace.owner}
              value={workspace.owner}
              icon={<WorkspaceTile name={workspaceName(workspace)} />}
            >
              <span className="workspace-switcher-item">
                {workspaceName(workspace)}
              </span>
              <span className="workspace-switcher-role">
                {workspace.personal
                  ? "Only you"
                  : workspaceRoleLabels[
                      workspace.role as keyof typeof workspaceRoleLabels
                    ]}
              </span>
            </Menu.RadioItem>
          ))}
        </Menu.RadioGroup>
        <Menu.Item icon={<PlusIcon />} onClick={() => go("new-workspace")}>
          Create company workspace
        </Menu.Item>
        {company ? (
          <>
            <Menu.Separator />
            {current.role === "admin" ? (
              <Menu.Item
                icon={<UserPlusIcon />}
                onClick={() => go("workspace/members?invite")}
              >
                Invite people
              </Menu.Item>
            ) : null}
            {current.role === "billing" ? null : (
              <Menu.Item
                icon={<SettingsIcon />}
                onClick={() =>
                  go(
                    current.role === "admin"
                      ? "workspace/general"
                      : "workspace/members",
                  )
                }
              >
                Workspace settings
              </Menu.Item>
            )}
          </>
        ) : null}
      </Menu.Content>
    </Menu>
  );
}
