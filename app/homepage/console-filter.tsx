import { Menu, MenuChecks, MenuLine, MenuChoices } from "./console-menu.tsx";
import { Fragment } from "react";
import { Icon } from "./icons.tsx";

export type FilterGroup = { name: string } & (
  | { options: string[]; toggle?: never }
  | { toggle: [string, string] }
);

/** One small button that opens every filter a list has. What is chosen shows as chips under the header. */
export function Filter({
  label = "Filter",
  groups,
  picked,
  onPick,
}: {
  label?: string;
  groups: FilterGroup[];
  picked: string[];
  onPick: (option: string) => void;
}) {
  return (
    <Menu
      label={label}
      className="w-[13rem]"
      trigger={
        <button
          type="button"
          aria-label={label}
          data-tip={label}
          className={`relative flex size-8 cursor-pointer items-center justify-center rounded-[0.4375rem] transition-colors hover:bg-white/[0.06] hover:text-white data-[state=open]:bg-white/[0.06] data-[state=open]:text-white max-lg:size-11 ${picked.length ? "text-white" : "text-[#858585]"}`}
        >
          <Icon name="filter" className="size-[1.0625rem]" />
        </button>
      }
    >
      {groups.map((g, i) => (
        <Fragment key={g.name}>
          {i > 0 && <MenuLine />}
          {g.toggle ? (
            <>
              <p className="px-2 py-1 text-[#858585]">{g.name}</p>
              <MenuChoices
                value={picked.includes(g.toggle[1]) ? g.toggle[1] : g.toggle[0]}
                choices={g.toggle.map((value) => ({
                  value,
                  name: value,
                }))}
                onChange={() => onPick(g.toggle[1])}
              />
            </>
          ) : (
            <MenuChecks {...g} picked={picked} onPick={onPick} />
          )}
        </Fragment>
      ))}
    </Menu>
  );
}

export function Chips({
  picked,
  onRemove,
  bare,
}: {
  picked: string[];
  onRemove: (option: string) => void;
  /** Without a line and padding of its own. */
  bare?: boolean;
}) {
  if (!picked.length) return null;
  return (
    <ul
      aria-label="Active filters"
      className={`flex shrink-0 flex-wrap gap-1.5 ${bare ? "w-full" : "border-b border-line px-4 py-2 lg:px-3"}`}
    >
      {picked.map((p) => (
        <li key={p}>
          <button
            type="button"
            aria-label={`Remove filter ${p}`}
            onClick={() => onRemove(p)}
            className="flex h-7 cursor-pointer items-center gap-1.5 rounded-[0.4375rem] bg-white/[0.07] pl-2 pr-1.5 text-[#c4c4c2] transition-colors hover:bg-white/[0.12] hover:text-white max-lg:h-11"
          >
            {p}
            <Icon name="close" className="size-[0.875rem]" stroke={2} />
          </button>
        </li>
      ))}
    </ul>
  );
}
