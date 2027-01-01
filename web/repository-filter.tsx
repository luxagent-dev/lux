import { useRef, useState, type KeyboardEvent } from "react";
import { MAX_PROJECTS } from "../src/finding-query.ts";
import { Button } from "./arc/button.tsx";
import { Input } from "./arc/field.tsx";
import { Popover } from "./arc/popover.tsx";
import { CheckIcon, CloseIcon, DownIcon } from "./icons.tsx";
import type { FindingQueue } from "./model.ts";
import { pickedIds, repositoryName } from "./picked-repositories.ts";
import { ControlTooltip } from "./ui.tsx";

const ALL = "All repositories";

/** Narrows the findings to one repository or several, beside their heading. */
export function RepositoryFilter({
  queue,
  picked,
  pick,
}: {
  queue: FindingQueue;
  /** See pickedIds. */
  picked: string;
  pick: (picked: string) => void;
}) {
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const ids = pickedIds(picked);
  const projects = queue.projects
    .map((project) => ({ ...project, name: repositoryName(project.name) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  // With one repository there is nothing to choose, only a choice to undo.
  if (projects.length < 2 && !ids.length) return null;
  const name = !ids.length
    ? ALL
    : ids.length > 1
      ? `${ids.length} repositories`
      : (projects.find(({ id }) => id === picked)?.name ??
        "Removed repository");
  const words = search.trim().toLowerCase();
  const found = projects.filter((project) =>
    project.name.toLowerCase().includes(words),
  );
  const toggle = (id: string) =>
    pick(
      (ids.includes(id)
        ? ids.filter((other) => other !== id)
        : [...ids, id]
      ).join(","),
    );
  const showAll = () => {
    pick("");
    setOpen(false);
  };
  const step = (event: KeyboardEvent) => {
    const options = [
      ...(list.current?.querySelectorAll<HTMLElement>(
        "[role=option]:not(:disabled)",
      ) ?? []),
    ];
    const typing = event.target === field.current;
    const at = options.indexOf(event.target as HTMLElement);
    const to = {
      ArrowDown: at + 1,
      ArrowUp: typing ? -1 : at - 1,
      ...(typing ? {} : { Home: 0, End: options.length - 1 }),
    }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    if (to < 0) field.current?.focus();
    else options[Math.min(to, options.length - 1)]?.focus();
  };
  const option = (
    id: string,
    label: string,
    openCount: number,
    chosen: boolean,
    choose: () => void,
  ) => (
    <Button
      key={id}
      variant="ghost"
      className="repository-option"
      role="option"
      aria-selected={chosen}
      // One stop for Tab. The arrows reach the others.
      tabIndex={id ? -1 : 0}
      disabled={!chosen && !!id && ids.length >= MAX_PROJECTS}
      onClick={choose}
    >
      <span className="arc-item-text">{label}</span>
      <span className="arc-item-value">{openCount} open</span>
      <span className="repository-option-mark">
        {chosen ? <CheckIcon size={16} /> : null}
      </span>
    </Button>
  );
  return (
    <div className="repository-filter">
      <Popover
        open={open}
        onOpenChange={(next) => {
          if (next) setSearch("");
          setOpen(next);
        }}
      >
        <ControlTooltip label={name} portal placement="below" onlyWhenClipped>
          <Popover.Trigger
            render={<Button ref={trigger} variant="ghost" size="sm" />}
          >
            <span className="repository-filter-name" data-tooltip-label="">
              {name}
            </span>
            <DownIcon size={16} />
          </Popover.Trigger>
        </ControlTooltip>
        <Popover.Content label="Repositories">
          <div className="repository-options" onKeyDown={step}>
            <Input
              ref={field}
              aria-label="Search repositories"
              placeholder="Search repositories"
              value={search}
              onValueChange={setSearch}
              onKeyDown={(event) => {
                if (event.key === "Enter" && words && found[0])
                  toggle(found[0].id);
              }}
            />
            <div
              ref={list}
              className="repository-options-list"
              role="listbox"
              aria-label="Repositories"
              aria-multiselectable="true"
            >
              {option("", ALL, queue.openCount, !ids.length, showAll)}
              {found.map(({ id, name, openCount }) =>
                option(id, name, openCount, ids.includes(id), () => toggle(id)),
              )}
            </div>
            {found.length ? null : (
              <p className="arc-menu-label" role="status">
                No repositories found
              </p>
            )}
          </div>
        </Popover.Content>
      </Popover>
      {ids.length ? (
        <ControlTooltip label="Show all repositories" portal placement="below">
          <Button
            size="sm"
            variant="ghost"
            shape="square"
            className="repository-filter-clear"
            aria-label="Show all repositories"
            icon={<CloseIcon />}
            onClick={() => {
              showAll();
              // This button goes with the choice.
              trigger.current?.focus();
            }}
          />
        </ControlTooltip>
      ) : null}
    </div>
  );
}
