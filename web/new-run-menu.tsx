import { Button } from "./arc/button.tsx";
import { Menu } from "./arc/menu.tsx";
import { AgentIcon, NewIcon, PlusIcon } from "./icons.tsx";
import { ControlTooltip, useClientReady } from "./ui.tsx";
import type { State } from "./model.ts";

/** Starts a run of an agent the workspace already has, or adds a new one. */
export function NewRunMenu({
  agents,
  start,
  create,
  align = "start",
}: {
  /** Empty when the person's role cannot run agents. */
  agents: Pick<State["agents"][number], "id" | "name">[];
  start: (id: string) => void;
  /** Absent when the person's role cannot add one. */
  create?: () => void;
  align?: "start" | "end";
}) {
  const ready = useClientReady();
  if (!agents.length && !create) return null;
  return (
    <Menu>
      <ControlTooltip label="Run an agent" portal placement="below">
        <Menu.Trigger
          render={
            <Button
              variant="ghost"
              shape="square"
              className="frame-action"
              aria-label="Run an agent"
              // Nothing can open it until the page handles clicks.
              disabled={!ready}
              icon={<NewIcon size={17} />}
            />
          }
        />
      </ControlTooltip>
      <Menu.Content align={align} className="new-run-menu">
        {agents.length ? (
          <Menu.Group>
            <Menu.Label>Pick an agent to run</Menu.Label>
            {agents.map((agent) => (
              <Menu.Item
                key={agent.id}
                icon={<AgentIcon />}
                onClick={() => start(agent.id)}
              >
                <span className="arc-item-text">{agent.name}</span>
              </Menu.Item>
            ))}
          </Menu.Group>
        ) : null}
        {agents.length && create ? <Menu.Separator /> : null}
        {create ? (
          <Menu.Item icon={<PlusIcon />} onClick={create}>
            New investigation
          </Menu.Item>
        ) : null}
      </Menu.Content>
    </Menu>
  );
}
