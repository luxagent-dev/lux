"use client";

import { useEffect, useRef, useState } from "react";
import type { Finding } from "./content/types.ts";
import {
  Button,
  FixMark,
  STATUS,
  type ConsoleState,
} from "./console-parts.tsx";
import { Menu, MenuItem } from "./console-menu.tsx";
import { Icon } from "./icons.tsx";

/** The one place a fix is decided on, the same in the inbox and on the fix itself. */
export function Decision({
  finding: f,
  app,
}: {
  finding: Finding;
  app: ConsoleState;
}) {
  const [asking, setAsking] = useState(false);
  const [note, setNote] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (asking) field.current?.focus({ preventScroll: true });
  }, [asking]);

  if (f.status !== "open")
    return (
      <div role="status" className="leading-[1.5]">
        <p className="flex min-h-[2.125rem] items-center gap-2 font-medium text-[#ededeb]">
          {f.status === "merging" ? (
            <span
              className="spin size-4 rounded-full border-[0.125rem] border-[#2c2c2c] border-t-merged"
              aria-hidden="true"
            />
          ) : (
            <FixMark status={f.status} />
          )}
          {STATUS[f.status]} {f.status === "revising" ? "" : f.fix.pr}
        </p>
        {f.status === "revising" && app.notes[f.id] && (
          <p className="text-[#a4a4a2]">“{app.notes[f.id]}”</p>
        )}
      </div>
    );

  if (asking)
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (note.trim()) app.revise(f.id, note.trim());
        }}
        onKeyDown={(e) => {
          if (e.key !== "Escape") return;
          e.stopPropagation();
          setAsking(false);
        }}
      >
        <textarea
          ref={field}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          rows={2}
          aria-label="What should change?"
          placeholder="What should change?"
          className="block w-full resize-none rounded-[0.5rem] border border-white/[0.12] bg-white/[0.03] px-3 py-2 leading-[1.5] text-ink outline-none transition-colors placeholder:text-[#7c7c7c] focus:border-white/[0.3] max-lg:text-[16px]"
        />
        <div className="mt-2 flex gap-2">
          <Button strong submit disabled={!note.trim()}>
            Send to Lux
          </Button>
          <Button onClick={() => setAsking(false)}>Cancel</Button>
        </div>
      </form>
    );

  return (
    <div className="flex flex-wrap gap-2">
      <Button strong onClick={() => app.merge(f.id)}>
        Approve and merge
      </Button>
      <span className="max-sm:hidden">
        <Button onClick={() => setAsking(true)}>Request changes</Button>
      </span>
      <Menu
        label="More actions"
        trigger={
          <button
            type="button"
            aria-label="More actions"
            data-tip="More actions"
            className="relative flex size-[2.125rem] cursor-pointer items-center justify-center rounded-[0.5rem] text-[#a4a4a2] transition-colors hover:bg-white/[0.06] hover:text-white data-[state=open]:bg-white/[0.06] data-[state=open]:text-white max-lg:size-10"
          >
            <Icon name="more" className="size-[1.125rem]" />
          </button>
        }
      >
        <MenuItem className="sm:hidden" onSelect={() => setAsking(true)}>
          Request changes
        </MenuItem>
        <MenuItem onSelect={() => app.dismiss(f.id)}>Dismiss finding</MenuItem>
      </Menu>
    </div>
  );
}
