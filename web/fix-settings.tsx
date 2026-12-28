import { ReadError, useRead } from "./read-error.tsx";
import { useCallback, useState, type FormEvent, type ReactNode } from "react";
import { workspaceApi } from "./workspace-api.ts";
import { flushSync } from "react-dom";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "@cloudflare/kumo/components/input";
import type { RequestFn } from "./model.ts";
import type { RepairSettings } from "../src/repair-plan.ts";
import { REPAIR_WORKSPACE_DEFAULTS as DEFAULTS } from "../src/repair-defaults.ts";
import {
  ControlTooltip,
  DialogFrame,
  focusAfterKey,
  NativeSelect,
  SettingsList,
  SettingsRow,
  SettingsSwitch,
  Stepper,
} from "./ui.tsx";
import { CloseIcon, PlusIcon, PreviousIcon } from "./icons.tsx";

type Installation = { installation_id: number; account_login: string };

const MAX_CHECKS = 6;
const MAX_FOLDERS = 10;

// Only the workspace fields count: the switch, repository, and limits are
// shown on the main page.
function usesDefaults(settings: RepairSettings) {
  const same = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every((item, index) => item === b[index]);
  return (
    !settings.buildScript &&
    settings.startScript === DEFAULTS.startScript &&
    same(settings.checkScripts, DEFAULTS.checkScripts) &&
    same(settings.sourcePaths, DEFAULTS.sourcePaths)
  );
}

function ControlRow({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="settings-row fix-control-row">
      <span className="settings-row-label">{label}</span>
      <span className="settings-row-value">{children}</span>
    </div>
  );
}

// A list of short names, such as check scripts or folders. Empty entries are
// dropped when the settings are saved.
function NameList({
  label,
  items,
  min,
  max,
  addLabel,
  onChange,
}: {
  label: string;
  items: string[];
  min: number;
  max: number;
  addLabel: string;
  onChange: (items: string[]) => void;
}) {
  return (
    <SettingsList label={label}>
      {items.map((item, index) => {
        const removeLabel = `Remove ${item.trim() || `${label.toLowerCase()} ${index + 1}`}`;
        return (
          <div className="settings-row fix-name-row" key={index}>
            <Input
              aria-label={`${label} ${index + 1}`}
              value={item}
              onChange={(event) =>
                onChange(
                  items.map((value, at) =>
                    at === index ? event.target.value : value,
                  ),
                )
              }
            />
            <ControlTooltip label={removeLabel}>
              <Button
                type="button"
                variant="ghost"
                shape="square"
                icon={<CloseIcon />}
                aria-label={removeLabel}
                disabled={items.length <= min}
                onClick={(event) => {
                  const list = event.currentTarget.closest(".settings-list");
                  // From a full list, the row that adds one comes back first.
                  flushSync(() =>
                    onChange(items.filter((_, at) => at !== index)),
                  );
                  focusAfterKey(
                    list?.querySelector<HTMLElement>(".fix-add-row"),
                  );
                }}
              />
            </ControlTooltip>
          </div>
        );
      })}
      {items.length < max ? (
        <SettingsRow
          className="fix-add-row"
          icon={<PlusIcon />}
          label={addLabel}
          onClick={() => onChange([...items, ""])}
        />
      ) : null}
    </SettingsList>
  );
}

export function FixSettingsDialog({
  readOnly,
  projectId,
  projectName,
  repository,
  request,
  onSaved,
  onClose,
}: {
  readOnly?: boolean;
  projectId: string;
  projectName?: string;
  /** Set for a repository project, which can only fix itself. */
  repository?: string;
  request: RequestFn;
  onSaved: () => void;
  onClose: () => void;
}) {
  const [settings, setSettings] = useState<RepairSettings>();
  const [installations, setInstallations] = useState<Installation[]>();
  const [repositories, setRepositories] = useState<string[]>([]);
  const [page, setPage] = useState<"main" | "build">("main");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const installationId =
    settings?.installationId || installations?.[0]?.installation_id;

  const readSettings = useCallback(
    async (signal: AbortSignal) => {
      const value = await request<{ settings: RepairSettings }>(
        `/api/projects/${projectId}/repairs`,
      );
      if (!signal.aborted) setSettings(value.settings);
    },
    [projectId, request],
  );
  const settingsError = useRead(readSettings, "Could not load fix settings.");
  const readInstallations = useCallback(
    async (signal: AbortSignal) => {
      const value = await request<{ installations: Installation[] }>(
        "/api/deployments/github",
      );
      if (!signal.aborted) setInstallations(value.installations);
    },
    [request],
  );
  const installationError = useRead(readOnly ? undefined : readInstallations);
  const readRepositories = useCallback(
    async (signal: AbortSignal) => {
      setRepositories([]);
      if (!installationId) return;
      const value = await request<{ repositories: { full_name: string }[] }>(
        "/api/reviews/repositories",
        "POST",
        { installationId, page: 1 },
      );
      if (!signal.aborted)
        setRepositories(value.repositories.map((r) => r.full_name));
    },
    [installationId, request],
  );
  const repositoryError = useRead(readOnly ? undefined : readRepositories);

  // All three reads supply the same form. Retry the failed ones together.
  const failures = [settingsError, installationError, repositoryError].filter(
    (failure) => failure !== null,
  );
  const firstFailure =
    failures.find((failure) => failure.status !== 403) ?? failures[0];

  const update = (change: Partial<RepairSettings>) =>
    setSettings((current) => current && { ...current, ...change });

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (readOnly || !settings || saving) return;
    const names = (items: string[]) =>
      items.map((item) => item.trim()).filter(Boolean);
    setSaving(true);
    setError("");
    try {
      await request(`/api/projects/${projectId}/repairs`, "PUT", {
        ...settings,
        installationId,
        buildScript: settings.buildScript?.trim() || undefined,
        startScript: settings.startScript.trim(),
        checkScripts: names(settings.checkScripts),
        sourcePaths: names(settings.sourcePaths),
      });
      onSaved();
      onClose();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not save fix settings.",
      );
      setSaving(false);
    }
  };

  const repositoryOptions = [
    ...new Set([
      ...(settings?.repository ? [settings.repository] : []),
      ...repositories,
    ]),
  ].filter(
    (name) => !repository || name.toLowerCase() === repository.toLowerCase(),
  );

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogFrame
        id="project-fix-settings"
        title="Automatic fixes"
        description={`For every agent in ${projectName || "this project"}.`}
        onClose={onClose}
        footer={
          readOnly ? undefined : (
            <>
              <Button type="button" variant="secondary" onClick={onClose}>
                Cancel
              </Button>
              <Button
                type="submit"
                form="fix-settings-form"
                variant="secondary"
                className="primary-action"
                aria-busy={saving}
                disabled={!settings || saving}
              >
                {saving ? "Saving…" : "Save"}
              </Button>
            </>
          )
        }
      >
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
        {firstFailure && (
          <ReadError
            {...firstFailure}
            pending={failures.some((failure) => failure.pending)}
            retry={() => {
              for (const failure of failures)
                if (failure.status !== 403) failure.retry();
            }}
          />
        )}
        {!settings ? (
          settingsError || error ? null : (
            <p role="status">Loading fix settings…</p>
          )
        ) : readOnly ? (
          <SettingsList label="Automatic fixes">
            <SettingsRow
              label="Repository"
              value={settings.repository || "None"}
            />
            <SettingsRow
              label="Time limit"
              value={settings.maxMinutes + " min"}
            />
            <SettingsRow
              label="Cost limit"
              value={`$${(settings.maxCostCents / 100).toFixed(2)}`}
            />
          </SettingsList>
        ) : (
          <form
            id="fix-settings-form"
            className="fix-settings"
            onSubmit={(event) => void save(event)}
          >
            {page === "main" ? (
              <>
                <div className="fix-settings-group">
                  <SettingsList label="Draft fixes">
                    <SettingsSwitch
                      label="Draft fixes"
                      checked={settings.enabled}
                      onCheckedChange={(enabled) => update({ enabled })}
                    />
                  </SettingsList>
                  <p className="settings-list-note">
                    {repository
                      ? "When a test reproduces a bug, Lux opens a draft pull request."
                      : "When an agent confirms a bug, Lux opens a draft pull request."}
                  </p>
                </div>
                <div className="fix-settings-group">
                  <SettingsList label="Repository">
                    {installations && installations.length > 1 ? (
                      <ControlRow label="GitHub account">
                        <NativeSelect
                          aria-label="GitHub account"
                          value={String(installationId || "")}
                          onChange={(event) =>
                            update({
                              installationId: Number(event.target.value),
                              repository: undefined,
                            })
                          }
                        >
                          {installations.map((item) => (
                            <option
                              key={item.installation_id}
                              value={String(item.installation_id)}
                            >
                              {item.account_login}
                            </option>
                          ))}
                        </NativeSelect>
                      </ControlRow>
                    ) : null}
                    <ControlRow label="Repository">
                      {installations && !installations.length ? (
                        <a
                          href={workspaceApi("/api/integrations/github/start")}
                        >
                          Connect GitHub
                        </a>
                      ) : (
                        <NativeSelect
                          aria-label="Repository"
                          value={settings.repository || ""}
                          onChange={(event) =>
                            update({
                              repository: event.target.value || undefined,
                            })
                          }
                        >
                          <option value="">Choose a repository</option>
                          {repositoryOptions.map((name) => (
                            <option key={name} value={name}>
                              {name}
                            </option>
                          ))}
                        </NativeSelect>
                      )}
                    </ControlRow>
                    <SettingsRow
                      label={
                        repository ? "Checks and folders" : "Build and checks"
                      }
                      value={usesDefaults(settings) ? "Defaults" : "Custom"}
                      onClick={() => setPage("build")}
                    />
                  </SettingsList>
                  <p className="settings-list-note">
                    Public repositories only. Fixes run in a hosted sandbox with
                    no saved credentials.
                  </p>
                </div>
                <div className="fix-settings-group">
                  <h3>Each fix</h3>
                  <SettingsList label="Each fix">
                    <ControlRow label="Time limit">
                      <Stepper
                        label="Time limit"
                        value={settings.maxMinutes}
                        min={1}
                        max={20}
                        step={1}
                        format={(value) => `${value} min`}
                        onChange={(maxMinutes) => update({ maxMinutes })}
                      />
                    </ControlRow>
                    <ControlRow label="Cost limit">
                      <Stepper
                        label="Cost limit"
                        value={settings.maxCostCents}
                        min={25}
                        max={500}
                        step={25}
                        format={(value) => `$${(value / 100).toFixed(2)}`}
                        onChange={(maxCostCents) => update({ maxCostCents })}
                      />
                    </ControlRow>
                  </SettingsList>
                  <p className="settings-list-note">
                    Cost is projected. Up to 3 fixes a day.
                  </p>
                </div>
              </>
            ) : (
              <>
                <div className="fix-settings-back">
                  <Button
                    type="button"
                    variant="ghost"
                    icon={<PreviousIcon />}
                    onClick={() => setPage("main")}
                  >
                    Back
                  </Button>
                  <h3>
                    {repository ? "Checks and folders" : "Build and checks"}
                  </h3>
                </div>
                {repository ? null : (
                  <div className="fix-settings-group">
                    <h3>Scripts</h3>
                    <Input
                      label="Start script"
                      description={`npm run ${settings.startScript || DEFAULTS.startScript} must serve the app on the PORT environment variable.`}
                      value={settings.startScript}
                      onChange={(event) =>
                        update({ startScript: event.target.value })
                      }
                    />
                    <Input
                      label="Build script"
                      placeholder="None"
                      value={settings.buildScript || ""}
                      onChange={(event) =>
                        update({ buildScript: event.target.value })
                      }
                    />
                  </div>
                )}
                <div className="fix-settings-group">
                  <h3>Checks</h3>
                  <NameList
                    label="Check"
                    items={settings.checkScripts}
                    min={0}
                    max={MAX_CHECKS}
                    addLabel="Add check"
                    onChange={(checkScripts) => update({ checkScripts })}
                  />
                  <p className="settings-list-note">
                    {repository
                      ? "Each check is a package.json script and must pass after the fix."
                      : "Each check runs with npm run and must pass after the fix."}
                  </p>
                </div>
                <div className="fix-settings-group">
                  <h3>Folders the fix can change</h3>
                  <NameList
                    label="Folder"
                    items={settings.sourcePaths}
                    min={1}
                    max={MAX_FOLDERS}
                    addLabel="Add folder"
                    onChange={(sourcePaths) => update({ sourcePaths })}
                  />
                </div>
              </>
            )}
          </form>
        )}
      </DialogFrame>
    </Dialog.Root>
  );
}
