import { useState, type FormEvent } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "@cloudflare/kumo/components/input";
import {
  projectRepository,
  sameProjectOrigin,
} from "../src/repository-address.ts";
import type { RequestFn, State } from "./model.ts";
import { DialogFrame } from "./ui.tsx";

/** The apps where Lux may check bugs it found in a repository's code. */
export const runningApps = (
  projects: State["projects"],
  repository: string,
): State["projects"] =>
  projects.filter(
    (project) =>
      !projectRepository(project) &&
      project.sourceRepository?.toLowerCase() === repository.toLowerCase(),
  );

/** An app's origin. Accepts "example.com" as well as a full address. */
export function appOrigin(text: string) {
  const value = text.trim();
  const address = /^[a-z][a-z0-9+.-]*:\/\//i.test(value)
    ? value
    : `https://${value}`;
  if (!URL.canParse(address)) return undefined;
  const url = new URL(address);
  return /^https?:$/.test(url.protocol) &&
    (url.hostname.includes(".") || url.hostname === "localhost")
    ? url.origin
    : undefined;
}

/** Adds or removes the running app of a repository's project. */
export function RunningAppDialog({
  repository,
  projects,
  request,
  refresh,
  notify,
  close,
}: {
  repository: string;
  projects: State["projects"];
  request: RequestFn;
  refresh: () => Promise<void>;
  notify: (message: string) => void;
  close: () => void;
}) {
  const [address, setAddress] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const apps = runningApps(projects, repository);

  async function act(change: () => Promise<unknown>, done: string) {
    setSaving(true);
    setError("");
    try {
      await change();
      await refresh();
      close();
      notify(done);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not save this app.",
      );
    } finally {
      setSaving(false);
    }
  }
  function add(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    const origin = appOrigin(address);
    if (!origin || projectRepository({ origin })) {
      setError("Enter an address like https://staging.example.com.");
      document.getElementById("running-app-address")?.focus();
      return;
    }
    const known = projects.find((project) =>
      sameProjectOrigin(project.origin, origin),
    );
    void act(
      () =>
        known
          ? request(`/api/projects/${known.id}`, "PATCH", {
              sourceRepository: repository,
            })
          : request("/api/projects", "POST", {
              origin,
              sourceRepository: repository,
            }),
      "Running app added.",
    );
  }
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !saving) close();
      }}
    >
      <DialogFrame
        id="running-app"
        title="Running app"
        description={`Lux can also check bugs from ${repository} in a running copy of the app.`}
        onClose={close}
        closeDisabled={saving}
        footer={
          <>
            <Button
              type="button"
              variant="secondary"
              disabled={saving}
              onClick={close}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              form="running-app-form"
              className="primary-action"
              disabled={saving}
            >
              {saving ? "Saving…" : "Add app"}
            </Button>
          </>
        }
      >
        <form
          id="running-app-form"
          className="investigation-form"
          onSubmit={add}
          noValidate
        >
          {apps.map((app) => (
            <div key={app.id} className="investigation-repository">
              <strong>{app.origin}</strong>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={`Remove ${app.origin}`}
                disabled={saving}
                onClick={() =>
                  void act(
                    () =>
                      request(`/api/projects/${app.id}`, "PATCH", {
                        sourceRepository: null,
                      }),
                    "Running app removed.",
                  )
                }
              >
                Remove
              </Button>
            </div>
          ))}
          <Input
            id="running-app-address"
            label="App address"
            autoFocus
            inputMode="url"
            autoComplete="url"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="https://staging.example.com"
            value={address}
            onValueChange={(value) => {
              setAddress(value);
              setError("");
            }}
          />
          {error ? (
            <p className="form-error" role="alert">
              {error}
            </p>
          ) : null}
        </form>
      </DialogFrame>
    </Dialog.Root>
  );
}
