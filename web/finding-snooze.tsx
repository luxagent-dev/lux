import { useRef, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import { DialogFrame } from "./ui.tsx";
import { date, type RequestFn } from "./model.ts";
import type { Finding } from "../src/domain.ts";
import { isFindingSnoozed } from "../src/finding-snooze-status.ts";

function localInput(value: string) {
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
        .toISOString()
        .slice(0, 16)
    : "";
}
export function SnoozeField({
  value,
  onChange,
  disabled = false,
}: {
  value: string | null;
  onChange: (value: string | null) => void;
  disabled?: boolean;
}) {
  const original = useRef(
    isFindingSnoozed({ snoozedUntil: value || undefined }) ? value : null,
  );
  const [choice, setChoice] = useState(original.current ? "saved" : "none");
  return (
    <div className="finding-snooze-field">
      <Select
        label="Snooze"
        aria-label="Snooze"
        value={choice}
        disabled={disabled}
        items={{
          none: "Not snoozed",
          ...(original.current ? { saved: date(original.current) } : {}),
          tomorrow: "Tomorrow at 9:00",
          monday: "Next Monday at 9:00",
          week: "In one week",
          custom: "Choose date and time",
        }}
        onValueChange={(option) => {
          const selected = String(option);
          setChoice(selected);
          if (selected === "none") return onChange(null);
          if (selected === "saved") return onChange(original.current);
          if (selected === "custom") return onChange(value || "");
          const next = new Date();
          if (selected === "week") next.setDate(next.getDate() + 7);
          else {
            next.setDate(
              next.getDate() +
                (selected === "tomorrow" ? 1 : (8 - next.getDay()) % 7 || 7),
            );
            next.setHours(9, 0, 0, 0);
          }
          onChange(next.toISOString());
        }}
      />
      {choice === "custom" ? (
        <Input
          label="Snooze until"
          type="datetime-local"
          value={value ? localInput(value) : ""}
          min={localInput(new Date(Date.now() + 60_000).toISOString())}
          disabled={disabled}
          required
          onValueChange={(value) =>
            onChange(value ? new Date(value).toISOString() : "")
          }
        />
      ) : null}
      {value ? (
        <p className="hint">
          Finding alerts pause for this workspace until {date(value)}.
        </p>
      ) : null}
    </div>
  );
}

export function FindingSnoozeDialog({
  finding,
  request,
  saved,
  close,
}: {
  finding: Finding;
  request: RequestFn;
  saved: () => Promise<unknown>;
  close: () => void;
}) {
  const [draft, setDraft] = useState<string | null>(
    isFindingSnoozed(finding) ? finding.snoozedUntil! : null,
  );
  const [state, setState] = useState<
    { phase: "editing"; error?: string } | { phase: "saving" }
  >({ phase: "editing" });
  const busy = state.phase === "saving";
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogFrame
        id="finding-snooze"
        title="Snooze finding"
        onClose={() => {
          if (!busy) close();
        }}
        closeDisabled={busy}
        footer={
          <>
            <Button variant="secondary" disabled={busy} onClick={close}>
              Cancel
            </Button>
            <Button
              type="submit"
              form="finding-snooze-form"
              disabled={busy || draft === ""}
            >
              {busy ? "Saving…" : "Save snooze"}
            </Button>
          </>
        }
      >
        <form
          id="finding-snooze-form"
          className="finding-snooze-field"
          onSubmit={async (event) => {
            event.preventDefault();
            if (busy || draft === "") return;
            setState({ phase: "saving" });
            try {
              await request(`/api/findings/${finding.id}/queue`, "PUT", {
                snoozedUntil: draft,
              });
              await saved();
              close();
            } catch (cause) {
              setState({
                phase: "editing",
                error:
                  cause instanceof Error
                    ? cause.message
                    : "Could not save this snooze.",
              });
            }
          }}
        >
          <SnoozeField value={draft} onChange={setDraft} disabled={busy} />
          {state.phase === "editing" && state.error ? (
            <p role="alert" className="form-error">
              {state.error}
            </p>
          ) : null}
        </form>
      </DialogFrame>
    </Dialog.Root>
  );
}
