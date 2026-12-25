import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "./arc/button.tsx";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "./arc/field.tsx";
import { LinkIcon, SaveViewIcon, ViewsIcon } from "./icons.tsx";
import { ControlTooltip, DialogFrame } from "./ui.tsx";
import type { RequestFn } from "./model.ts";
import {
  findingViewHash,
  type FindingView,
  type FindingViewQuery,
} from "../src/finding-view-inputs.ts";

type Panel =
  | { kind: "closed" }
  | {
      kind: "list";
      phase: "loading" | "ready";
      views: FindingView[];
      error?: string;
    }
  | {
      kind: "edit";
      phase: "editing" | "saving";
      id: string;
      name: string;
      query: FindingViewQuery;
      rename: boolean;
      error?: string;
    }
  | {
      kind: "delete";
      phase: "confirming" | "deleting";
      view: FindingView;
      error?: string;
    };

export function FindingViews({
  request,
  workspaceOwner,
  query,
  filtered,
  slot,
  apply,
  readOnly = false,
}: {
  /** Opens saved views without offering to change them. */
  readOnly?: boolean;
  request: RequestFn;
  workspaceOwner: string;
  query: FindingViewQuery;
  filtered: boolean;
  /** Where the actions for the current view go. */
  slot: HTMLElement | null;
  apply: (query: FindingViewQuery) => void;
}) {
  const [panel, setPanel] = useState<Panel>({ kind: "closed" });
  const [copyMessage, setCopyMessage] = useState("");
  const generation = useRef(0),
    trigger = useRef<HTMLElement | null>(null);
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );
  const busy =
    (panel.kind === "edit" && panel.phase === "saving") ||
    (panel.kind === "delete" && panel.phase === "deleting");
  const close = () => {
    if (busy) return;
    generation.current++;
    setPanel({ kind: "closed" });
    requestAnimationFrame(
      () => trigger.current?.isConnected && trigger.current.focus(),
    );
  };
  const list = async () => {
    const attempt = ++generation.current;
    setPanel({ kind: "list", phase: "loading", views: [] });
    try {
      const views = await request<FindingView[]>(
        "/api/findings/views/search",
        "POST",
        { workspaceOwner },
      );
      if (attempt === generation.current)
        setPanel({ kind: "list", phase: "ready", views });
    } catch (cause) {
      if (attempt === generation.current)
        setPanel({
          kind: "list",
          phase: "ready",
          views: [],
          error:
            cause instanceof Error
              ? cause.message
              : "Could not load saved views.",
        });
    }
  };
  const save = async () => {
    if (panel.kind !== "edit" || busy) return;
    const attempt = ++generation.current;
    setPanel({ ...panel, phase: "saving", error: undefined });
    try {
      await request(`/api/findings/views/${panel.id}`, "PUT", {
        name: panel.name,
        query: panel.query,
        workspaceOwner,
      });
      if (attempt !== generation.current) return;
      setPanel({ kind: "closed" });
      requestAnimationFrame(
        () => trigger.current?.isConnected && trigger.current.focus(),
      );
    } catch (cause) {
      if (attempt === generation.current)
        setPanel({
          ...panel,
          phase: "editing",
          error:
            cause instanceof Error
              ? cause.message
              : "Could not save this view.",
        });
    }
  };
  const remove = async () => {
    if (panel.kind !== "delete" || busy) return;
    const attempt = ++generation.current;
    setPanel({ ...panel, phase: "deleting", error: undefined });
    try {
      await request(`/api/findings/views/${panel.view.id}`, "DELETE", {
        workspaceOwner,
      });
      if (attempt === generation.current) await list();
    } catch (cause) {
      if (attempt === generation.current)
        setPanel({
          ...panel,
          phase: "confirming",
          error:
            cause instanceof Error
              ? cause.message
              : "Could not delete this view.",
        });
    }
  };
  return (
    <div className="finding-view-controls">
      <ControlTooltip label="Saved views" portal placement="below">
        <Button
          variant="ghost"
          shape="square"
          icon={<ViewsIcon />}
          aria-label="Views"
          disabled={!workspaceOwner}
          onClick={(event) => {
            trigger.current = event.currentTarget;
            void list();
          }}
        />
      </ControlTooltip>
      {filtered && slot
        ? createPortal(
            <>
              {readOnly ? null : (
                <ControlTooltip label="Save view" portal placement="below">
                  <Button
                    variant="ghost"
                    shape="square"
                    icon={<SaveViewIcon />}
                    aria-label="Save view"
                    onClick={(event) => {
                      trigger.current = event.currentTarget;
                      setPanel({
                        kind: "edit",
                        phase: "editing",
                        id: crypto.randomUUID(),
                        name: "",
                        query,
                        rename: false,
                      });
                    }}
                  />
                </ControlTooltip>
              )}
              <ControlTooltip label="Copy view link" portal placement="below">
                <Button
                  variant="ghost"
                  shape="square"
                  icon={<LinkIcon />}
                  aria-label="Copy view link"
                  onClick={() => {
                    const link = new URL(
                      window.location.pathname,
                      window.location.origin,
                    );
                    link.hash = findingViewHash(query, workspaceOwner);
                    void navigator.clipboard.writeText(link.href).then(
                      () => setCopyMessage("View link copied."),
                      () =>
                        setCopyMessage(
                          "Could not copy the link. Copy the page address instead.",
                        ),
                    );
                  }}
                />
              </ControlTooltip>
            </>,
            slot,
          )
        : null}
      {copyMessage ? (
        <span className="finding-view-feedback" role="status">
          {copyMessage}
        </span>
      ) : null}
      <Dialog.Root
        open={panel.kind !== "closed"}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        {panel.kind !== "closed" ? (
          <DialogFrame
            id="finding-views"
            title={
              panel.kind === "list"
                ? "Saved views"
                : panel.kind === "delete"
                  ? "Delete view"
                  : panel.rename
                    ? "Rename view"
                    : "Save view"
            }
            onClose={close}
            closeDisabled={busy}
            footer={
              panel.kind === "edit" ? (
                <>
                  <Button variant="secondary" disabled={busy} onClick={close}>
                    Cancel
                  </Button>
                  <Button
                    variant="primary"
                    type="submit"
                    form="finding-view-form"
                    disabled={busy || !panel.name.trim()}
                  >
                    {busy
                      ? "Saving…"
                      : panel.rename
                        ? "Save name"
                        : "Save view"}
                  </Button>
                </>
              ) : panel.kind === "delete" ? (
                <>
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => void list()}
                  >
                    Cancel
                  </Button>
                  <Button
                    variant="danger"
                    disabled={busy}
                    onClick={() => void remove()}
                  >
                    {busy ? "Deleting…" : "Delete view"}
                  </Button>
                </>
              ) : undefined
            }
          >
            {panel.kind === "list" ? (
              <div className="finding-saved-views">
                {panel.phase === "loading" ? (
                  <p role="status">Loading views…</p>
                ) : panel.error ? (
                  <>
                    <p role="alert">{panel.error}</p>
                    <Button onClick={() => void list()}>Retry</Button>
                  </>
                ) : panel.views.length ? (
                  panel.views.map((view) => (
                    <div className="finding-saved-view" key={view.id}>
                      <Button
                        variant="ghost"
                        className="finding-saved-view-name"
                        onClick={() => {
                          apply(view.query);
                          close();
                        }}
                      >
                        {view.name}
                      </Button>
                      <Button
                        variant="ghost"
                        aria-label={`Rename ${view.name}`}
                        onClick={() =>
                          setPanel({
                            kind: "edit",
                            phase: "editing",
                            id: view.id,
                            name: view.name,
                            query: view.query,
                            rename: true,
                          })
                        }
                      >
                        Rename
                      </Button>
                      <Button
                        variant="ghost"
                        aria-label={`Delete ${view.name}`}
                        onClick={() =>
                          setPanel({
                            kind: "delete",
                            phase: "confirming",
                            view,
                          })
                        }
                      >
                        Delete
                      </Button>
                    </div>
                  ))
                ) : (
                  <p>
                    No saved views yet. Filter your findings, then choose Save
                    view.
                  </p>
                )}
              </div>
            ) : panel.kind === "edit" ? (
              <form
                id="finding-view-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void save();
                }}
              >
                <Input
                  label="View name"
                  value={panel.name}
                  onValueChange={(name) => setPanel({ ...panel, name })}
                  maxLength={80}
                  required
                  autoFocus
                  disabled={busy}
                />
                {panel.error ? (
                  <p role="alert" className="form-error">
                    {panel.error}
                  </p>
                ) : null}
              </form>
            ) : (
              <>
                <p>Delete “{panel.view.name}”?</p>
                {panel.error ? (
                  <p role="alert" className="form-error">
                    {panel.error}
                  </p>
                ) : null}
              </>
            )}
          </DialogFrame>
        ) : null}
      </Dialog.Root>
    </div>
  );
}
