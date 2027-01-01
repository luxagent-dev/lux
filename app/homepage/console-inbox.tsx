import type { MouseEvent } from "react";
import { SeverityMark } from "../../web/severity-mark.tsx";
import { matchParts } from "../../web/search-match.ts";
import { ListMark } from "./console-parts.tsx";
import type { Finding } from "./content/types.ts";
import { levelOf } from "./severity-level.ts";

export function highlight(text: string, query: string) {
  return matchParts(text, query).map((part, index) =>
    index % 2 ? (
      <mark key={index} className="rounded-[0.25rem] bg-white/[0.1] text-white">
        {part}
      </mark>
    ) : (
      part
    ),
  );
}

export function InboxRow({
  finding: f,
  query = "",
  unread,
  active,
  checking,
  onPick,
}: {
  finding: Finding;
  query?: string;
  unread?: boolean;
  active?: boolean;
  checking: boolean;
  onPick: (e: MouseEvent) => void;
}) {
  return (
    <li
      className={`relative grid grid-cols-[0.5rem_minmax(0,1fr)_auto] gap-x-2 gap-y-1 border-b border-white/[0.05] py-3 pl-2 pr-4 text-[max(0.8125rem,13px)] ${active ? "lg:bg-white/[0.07]" : "hover:bg-white/[0.035]"}`}
    >
      <span className="flex h-5 items-center justify-center">
        {unread && (
          <span
            role="img"
            aria-label="Unread"
            className="size-1.5 rounded-full bg-ink"
          />
        )}
      </span>
      <button
        type="button"
        data-row={f.id}
        aria-current={active || undefined}
        onClick={onPick}
        className={`cursor-pointer text-left leading-5 after:absolute after:inset-0 [overflow-wrap:anywhere] ${unread ? "font-medium text-ink" : "text-[#c4c4c2]"}`}
      >
        {highlight(f.title, query)}
      </button>
      <ListMark status={f.status} checking={checking} />
      <span className="col-start-2 flex min-w-0 items-center gap-2 text-[max(0.75rem,12px)] leading-4 text-[#858585]">
        <SeverityMark level={levelOf(f.severity)} />
        <span className="truncate">{highlight(f.page, query)}</span>
      </span>
      <span className="text-right text-[max(0.75rem,12px)] leading-4 tabular-nums text-[#858585]">
        {f.age}
      </span>
    </li>
  );
}
