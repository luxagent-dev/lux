"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { FindingStateMark } from "../../web/finding-state-mark.tsx";
import type { Finding, FindingStatus, Fixed } from "./content/types.ts";
import { Dialog, Field } from "./console-dialog.tsx";
import {
  Button,
  FixMark,
  fixName,
  stateOf,
  STATUSES,
  type ConsoleState,
} from "./console-parts.tsx";
import { Menu, MenuChoices, MenuItem } from "./console-menu.tsx";
import { Icon } from "./icons.tsx";

const more = (
  <button
    type="button"
    aria-label="More actions"
    data-tip="More actions"
    className="relative flex size-[2.125rem] cursor-pointer items-center justify-center rounded-[0.5rem] text-[#a4a4a2] transition-colors hover:bg-white/[0.06] hover:text-white data-[state=open]:bg-white/[0.06] data-[state=open]:text-white max-lg:size-11"
  >
    <Icon name="more" className="size-[1.125rem]" />
  </button>
);

/** What can be done with a finding: move it on, send it to Linear, or open its draft fix. */
export function FindingActions({
  finding: f,
  app,
}: {
  finding: Finding;
  app: ConsoleState;
}) {
  const [reason, setReason] = useState<string>();
  const issue = app.issues[f.id];
  const waiting = app.waiting.includes(f.id);
  const open = stateOf(f.status).category === "open";
  return (
    <div className="finding-actions flex flex-wrap items-center gap-2">
      {f.fix ? (
        <Button strong onClick={() => app.go(`reviews/${f.id}`)}>
          Review fix
        </Button>
      ) : (
        open &&
        !issue && (
          <Button strong onClick={() => app.makeIssue(f.id)}>
            Create Linear issue
          </Button>
        )
      )}
      <Menu
        label="State"
        side="top"
        align="start"
        className="min-w-[11rem]"
        trigger={
          <button
            type="button"
            aria-label={`State: ${stateOf(f.status).name}`}
            className="flex h-[2.125rem] cursor-pointer items-center gap-2 whitespace-nowrap rounded-[0.5rem] border border-white/[0.1] bg-white/[0.04] px-3 font-medium text-[#ededeb] transition hover:border-white/[0.22] hover:text-white max-lg:h-11"
          >
            <FindingStateMark state={stateOf(f.status)} />
            {stateOf(f.status).name}
            <Icon name="open" className="size-[0.875rem] text-[#858585]" />
          </button>
        }
      >
        <MenuChoices
          value={f.status}
          onChange={(to) =>
            to === "invalid"
              ? setReason("")
              : app.move(f.id, to as FindingStatus)
          }
          choices={STATUSES.map((value) => ({
            value,
            name: stateOf(value).name,
          }))}
        />
      </Menu>
      {/* on a pull request the next commit is the check, so there is nothing to mark */}
      {open && (
        <Menu label="More actions" side="top" trigger={more}>
          {f.fix && (
            <MenuItem
              icon="check"
              onSelect={() => app.markFixed(f.id, !waiting)}
            >
              {waiting ? "Undo mark fixed" : "Mark fixed"}
            </MenuItem>
          )}
          <MenuItem icon="close" onSelect={() => setReason("")}>
            Not a bug
          </MenuItem>
        </Menu>
      )}
      {reason !== undefined && (
        <Dialog
          title="Not a bug"
          text="Lux agents will treat this behavior as expected and stop reporting it."
          confirm="Mark not a bug"
          ready={!!reason.trim()}
          onConfirm={() => app.move(f.id, "invalid", reason.trim())}
          onClose={() => setReason(undefined)}
        >
          <Field
            label="Why is this expected?"
            required
            autoFocus
            maxLength={2000}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </Dialog>
      )}
      {issue && <span className="px-1 text-[#a4a4a2]">{issue} in Linear</span>}
    </div>
  );
}

/** What can be done with the pull request of a draft fix. */
export function FixActions({
  finding: f,
  app,
}: {
  finding: Fixed;
  app: ConsoleState;
}) {
  const [asking, setAsking] = useState(false);
  const [dialog, setDialog] = useState<ReactNode>(null);
  const [note, setNote] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (asking) field.current?.focus({ preventScroll: true });
  }, [asking]);
  const { pr, state } = f.fix;

  if (state !== "draft" && state !== "ready")
    return (
      <div role="status" className="leading-[1.5]">
        <p className="flex min-h-[2.125rem] items-center gap-2 font-medium text-[#ededeb]">
          <FixMark state={state} />
          {fixName(state)} {state === "revising" ? "" : pr}
        </p>
        {state === "revising" && app.notes[f.id] && (
          <p className="text-[#a4a4a2]">“{app.notes[f.id]}”</p>
        )}
      </div>
    );

  if (asking)
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (note.trim()) app.decide(f.id, "revising", note.trim());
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
            Request changes
          </Button>
          <Button onClick={() => setAsking(false)}>Cancel</Button>
        </div>
      </form>
    );

  const confirm = (action: "Merge" | "Close") =>
    setDialog(
      <Dialog
        title={action === "Merge" ? `Merge ${pr} to main?` : `Close ${pr}?`}
        text={
          action === "Merge"
            ? "Its commits are squashed into one."
            : "The branch stays on GitHub."
        }
        confirm={action === "Merge" ? "Merge to main" : "Close PR"}
        onConfirm={() =>
          app.decide(f.id, action === "Merge" ? "merged" : "closed")
        }
        onClose={() => setDialog(null)}
      />,
    );

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        strong
        disabled={state === "draft"}
        onClick={() => confirm("Merge")}
      >
        Merge to main
      </Button>
      <span className="max-sm:hidden">
        <Button onClick={() => setAsking(true)}>Request changes</Button>
      </span>
      <Menu label="More actions" side="top" trigger={more}>
        <MenuItem className="sm:hidden" onSelect={() => setAsking(true)}>
          Request changes
        </MenuItem>
        <MenuItem onSelect={() => confirm("Close")}>Close PR</MenuItem>
      </Menu>
      {state === "draft" && (
        <span className="px-1 text-[#858585]">
          Still a draft. Mark it ready on GitHub first.
        </span>
      )}
      {dialog}
    </div>
  );
}
