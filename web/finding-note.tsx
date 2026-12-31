import { useState } from "react";
import { Button } from "./arc/button.tsx";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { InputArea } from "./arc/field.tsx";
import { DialogFrame } from "./dialog/dialog.tsx";
import type { RequestFn } from "./model.ts";

// Editing -> saving -> closed, or editing with an error. The draft survives a
// failed save; Cancel discards it.
export function FindingNoteDialog({
  id,
  note,
  request,
  saved,
  close,
}: {
  id: string;
  note?: string;
  request: RequestFn;
  saved: () => Promise<void> | void;
  close: () => void;
}) {
  const [draft, setDraft] = useState(note || "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const save = async () => {
    setSaving(true);
    setError("");
    try {
      await request(`/api/findings/${id}/queue`, "PUT", { note: draft });
      await saved();
      close();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save note.");
      setSaving(false);
    }
  };
  return (
    <Dialog.Root
      open
      disablePointerDismissal={saving}
      onOpenChange={(open) => {
        if (!open && !saving) close();
      }}
    >
      <DialogFrame
        id="finding-note"
        title={note ? "Edit note" : "Add note"}
        onClose={() => !saving && close()}
        footer={
          <>
            <Button variant="secondary" disabled={saving} onClick={close}>
              Cancel
            </Button>
            <Button
              variant="primary"
              type="submit"
              form="finding-note-form"
              disabled={draft.trim() === (note || "")}
              loading={saving}
              spinner={null}
            >
              {saving ? "Saving…" : "Save note"}
            </Button>
          </>
        }
      >
        <form
          id="finding-note-form"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <InputArea
            label="Note"
            autoFocus
            rows={5}
            maxLength={4000}
            value={draft}
            disabled={saving}
            onValueChange={setDraft}
          />
          {error ? (
            <p role="alert" className="error-text">
              {error}
            </p>
          ) : null}
        </form>
      </DialogFrame>
    </Dialog.Root>
  );
}
