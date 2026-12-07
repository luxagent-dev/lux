import type { ReactNode } from "react";
import type { WorkspaceSection } from "./model.ts";
import { navigate } from "./model.ts";
import { NativeSelect, SettingsPageContext } from "./ui.tsx";
import { WorkspaceTile } from "./workspace-switcher.tsx";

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
  sections,
  workspaceName,
  notice,
}: {
  section: WorkspaceSection;
  sections: WorkspaceSettingsSection[];
  workspaceName: string;
  /** Results and errors from the last action. */
  notice?: ReactNode;
}) {
  const current =
    sections.find(
      (item) => item.id === section && item.content !== undefined,
    ) ?? sections.find((item) => item.content !== undefined);
  return (
    <main className="app-main workspace-settings-page">
      <div className="page-shell workspace-settings">
        <nav className="workspace-settings-nav" aria-label="Workspace settings">
          <div className="workspace-settings-name">
            <WorkspaceTile name={workspaceName} />
            <span>{workspaceName}</span>
          </div>
          {sections.map((item) => (
            <a
              key={item.id}
              href={item.id === "usage" ? "#usage" : `#workspace/${item.id}`}
              aria-current={item.id === current?.id ? "page" : undefined}
            >
              {item.label}
            </a>
          ))}
        </nav>
        <div className="workspace-settings-picker">
          <label htmlFor="workspace-settings-section">Settings section</label>
          <NativeSelect
            id="workspace-settings-section"
            value={current?.id}
            onChange={(event) =>
              navigate(
                event.target.value === "usage"
                  ? "usage"
                  : `workspace/${event.target.value}`,
              )
            }
          >
            {sections.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </NativeSelect>
        </div>
        <section
          className="workspace-settings-content"
          aria-labelledby="workspace-settings-title"
        >
          {notice}
          {current?.ownHeading ? null : (
            <h1 id="workspace-settings-title">{current?.label}</h1>
          )}
          <SettingsPageContext.Provider value>
            {current?.content}
          </SettingsPageContext.Provider>
        </section>
      </div>
    </main>
  );
}
