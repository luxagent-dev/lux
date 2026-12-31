import {
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type Ref,
} from "react";
import { sharedViewPath } from "../src/page-address.ts";
import { dashboardHash } from "./address.ts";
import { Button } from "./arc/button.tsx";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "./arc/field.tsx";
import { DialogFrame } from "./dialog/dialog.tsx";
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

/** What the filter menu asks for. Focus returns to the element it names. */
export type FindingViewActions = {
  list: (from: HTMLElement | null) => void;
  save: (from: HTMLElement | null) => void;
  copyLink: () => void;
};

/** The dialogs for saved views. The filter menu opens them. */
export function FindingViews({
  ref,
  request,
  workspaceOwner,
  readOnly,
  query,
  apply,
  say,
}: {
  ref: Ref<FindingViewActions>;
  request: RequestFn;
  workspaceOwner: string;
  /** The person's role may open saved views but not change them. */
  readOnly: boolean;
  query: FindingViewQuery;
  apply: (query: FindingViewQuery) => void;
  /** Reports what happened to a copied link. */
  say: (message: string, failed?: boolean) => void;
}) {
  const [panel, setPanel] = useState<Panel>({ kind: "closed" });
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
  useImperativeHandle(ref, () => ({
    list: (from) => {
      trigger.current = from;
      void list();
    },
    save: (from) => {
      trigger.current = from;
      setPanel({
        kind: "edit",
        phase: "editing",
        id: crypto.randomUUID(),
        name: "",
        query,
        rename: false,
      });
    },
    copyLink: () => {
      const here = new URL(window.location.href);
      const link = new URL(
        sharedViewPath(
          here,
          dashboardHash(),
          findingViewHash(query, workspaceOwner),
        ),
        here.origin,
      );
      void navigator.clipboard.writeText(link.href).then(
        () => say("View link copied."),
        () =>
          say("Could not copy the link. Copy the page address instead.", true),
      );
    },
  }));
  return (
    <>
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
                    loading={busy}
                    spinner={null}
                    disabled={!panel.name.trim()}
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
                    loading={busy}
                    spinner={null}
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
                      {readOnly ? null : (
                        <>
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
                        </>
                      )}
                    </div>
                  ))
                ) : (
                  <p>
                    {readOnly
                      ? "No saved views yet."
                      : "No saved views yet. Filter your findings, then choose Save this view."}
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
                  busy={busy}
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
    </>
  );
}
