"use client";

import { useState, type FormEvent, type ReactNode } from "react";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "@cloudflare/kumo/components/input";
import { DialogFrame } from "./ui.tsx";

export type AdminRequest = <T>(
  path: string,
  method?: string,
  body?: unknown,
) => Promise<T>;

export const adminRequest =
  (owner: string, csrf: string): AdminRequest =>
  async (path, method = "GET", body) => {
    const init: RequestInit = {
      method,
      headers: {
        "content-type": "application/json",
        "x-lux-csrf": csrf,
        // Admin access belongs to the person, whichever workspace is open.
        "x-lux-workspace": owner,
      },
      signal: AbortSignal.timeout(20000),
    };
    if (body) init.body = JSON.stringify(body);
    const response = await fetch(path, init);
    const result = await response.json().catch(() => ({}));
    if (!response.ok)
      throw new Error(result.error || "That didn't work. Try again.");
    return result;
  };

// One admin change: its fields, the reason that every change needs, and what
// went wrong. It closes when the change is saved.
export function AdminDialog({
  title,
  description,
  submitLabel,
  destructive = false,
  minReason = 1,
  maxReason = 1000,
  save,
  close,
  children,
}: {
  title: string;
  description?: ReactNode;
  submitLabel: string;
  destructive?: boolean;
  minReason?: number;
  maxReason?: number;
  save: (reason: string) => Promise<unknown>;
  close: () => void;
  children?: ReactNode;
}) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await save(reason);
      return close();
    } catch (cause) {
      setError(
        cause instanceof Error && cause.name === "Error"
          ? cause.message
          : "Lux didn't answer. Try again.",
      );
    }
    setBusy(false);
  };
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
      disablePointerDismissal={busy}
    >
      <DialogFrame
        id="admin-change-dialog"
        title={title}
        description={description}
        onClose={close}
        closeDisabled={busy}
        footer={
          <>
            <Button variant="secondary" disabled={busy} onClick={close}>
              Cancel
            </Button>
            <Button
              type="submit"
              form="admin-change-form"
              variant={destructive ? "secondary-destructive" : "secondary"}
              className={destructive ? undefined : "primary-action"}
              disabled={busy}
            >
              {submitLabel}
            </Button>
          </>
        }
      >
        <form id="admin-change-form" onSubmit={(event) => void submit(event)}>
          {/* Always here, so a screen reader announces a new message. */}
          <div role="alert">
            {error ? <Banner variant="error" title={error} /> : null}
          </div>
          <fieldset disabled={busy}>
            {children}
            <Input
              label="Reason"
              autoComplete="off"
              required
              minLength={minReason}
              maxLength={maxReason}
              value={reason}
              onValueChange={setReason}
            />
          </fieldset>
        </form>
      </DialogFrame>
    </Dialog.Root>
  );
}
