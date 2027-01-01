import { useState } from "react";
import { Popover } from "./arc/popover.tsx";
import { Input } from "./arc/field.tsx";
import { Button as ArcButton } from "./arc/button.tsx";
import { CheckIcon, CloseIcon, DownIcon } from "./icons.tsx";
import type { FindingQueue } from "./model.ts";

export function RepositoryPicker({
  projects,
  value,
  change,
}: {
  projects: FindingQueue["projects"];
  value: string;
  change: (ids: string) => void;
}) {
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState(false);
  if (projects.length < 2) return null;
  const ids = value ? value.split(",") : [];
  const all = "All repositories";
  const name =
    ids.length > 1
      ? ids.length + " repositories"
      : projects.find((p) => p.id === value)?.name || all;
  const options = [...projects]
    .sort((a, b) => a.name.localeCompare(b.name))
    .filter((p) => p.name.toLowerCase().includes(search.trim().toLowerCase()));
  return (
    <div className="repo-picker">
      <Popover
        open={open}
        onOpenChange={(v) => {
          setOpen(v);
          setSearch("");
        }}
      >
        <Popover.Trigger
          render={<ArcButton variant="ghost" size="sm" title={name} />}
        >
          <span className="finding-list-area">{name}</span>
          <DownIcon size={16} />
        </Popover.Trigger>
        <Popover.Content label="Repositories">
          <div className="repo-options">
            <Input
              aria-label="Search repositories"
              placeholder="Search repositories"
              value={search}
              onValueChange={setSearch}
            />
            <div className="repo-scroll">
              {[
                {
                  id: "",
                  name: all,
                  openCount: projects.reduce(
                    (sum, p) => sum + (p.openCount ?? 0),
                    0,
                  ),
                },
                ...options,
              ].map((p) => {
                const checked = p.id ? ids.includes(p.id) : !ids.length;
                return (
                  <ArcButton
                    key={p.id}
                    variant="ghost"
                    className="repo-option"
                    aria-pressed={checked}
                    onClick={() => {
                      const next = !p.id
                        ? []
                        : checked
                          ? ids.filter((id) => id !== p.id)
                          : [...ids, p.id];
                      change(next.join(","));
                      if (!next.length) setOpen(false);
                    }}
                  >
                    <span className="arc-item-text">{p.name}</span>
                    <span className="arc-item-value">{p.openCount} open</span>
                    <span className="repo-tick">
                      {checked && <CheckIcon size={16} />}
                    </span>
                  </ArcButton>
                );
              })}
              {!options.length && (
                <div className="arc-menu-label">No repositories found</div>
              )}
            </div>
          </div>
        </Popover.Content>
      </Popover>
      {value && (
        <ArcButton
          size="sm"
          variant="ghost"
          shape="square"
          aria-label="Clear repository filter"
          title="Clear repository filter"
          onClick={() => change("")}
        >
          <CloseIcon />
        </ArcButton>
      )}
    </div>
  );
}
