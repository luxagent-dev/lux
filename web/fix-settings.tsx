import { ConnectGithub } from "./github-connect.tsx";
import { LinkButton } from "./arc/button.tsx";
import { ServiceLogo } from "./icons.tsx";
import {
  AutomaticRules,
  ReviewRules,
  AgentRules,
  ControlRow,
} from "./fix-rules.tsx";
import { ConfirmDialog } from "./confirmation.tsx";
import type { ScopedPage } from "./settings-scope.tsx";
import { useUnsavedChanges } from "./use-unsaved-changes";
import { SettingRoot } from "./ui";
import { useContext as useInline } from "react";
import { InlineId } from "./ui";
import { ReadError, useRead } from "./read-error.tsx";
import { useCallback, useEffect, useState, useRef } from "react";
import { flushSync } from "react-dom";
import { Button } from "@cloudflare/kumo/components/button";

import { Input } from "@cloudflare/kumo/components/input";
import type { RequestFn } from "./model.ts";
import type { RepairSettings } from "../src/repair-plan.ts";
import { REPAIR_WORKSPACE_DEFAULTS as DEFAULTS } from "../src/repair-defaults.ts";
import {
  ControlTooltip,
  focusAfterKey,
  NativeSelect,
  SettingsList,
  SettingsRow,
  SettingsSwitch,
  Stepper,
} from "./ui.tsx";
import { DialogFrame } from "./dialog/dialog.tsx";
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
  section,
  agentId,
  agentName,
  run,
  githubStart,
  readOnly,
  projectId,
  projectName,
  request,
  onSaved,
  onClose,
}: {
  section?: ScopedPage;
  agentId?: string;
  agentName?: string;
  run?: () => void;
  githubStart: string;
  readOnly?: boolean;
  projectId: string;
  projectName?: string;
  request: RequestFn;
  onSaved: () => void;
  onClose: () => void;
}) {
  const inline = useInline(InlineId) === "project-fix-settings";
  const [original, setOriginal] = useState<RepairSettings>();
  const [settings, setSettings] = useState<RepairSettings>();
  const [installations, setInstallations] = useState<Installation[]>();
  const [repositories, setRepositories] = useState<string[]>([]);
  const [page, setPage] = useState<"main" | "build">(
    section === "code-checks" ? "build" : "main",
  );
  const chooseRepo = !readOnly && (!section || section === "automatic-fixes");
  const [confirm, setConfirm] = useState(false);
  const [saved, setSaved] = useState(false);
  const revision = useRef<string | undefined>(undefined);
  const lock = useRef(false);
  const submit = useRef<HTMLButtonElement>(null);
  type Status = { settings: RepairSettings; revision?: string };
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const refused = useRef(false);
  // Save drops the focus while it is disabled. Return it after a refused
  // save, unless the person has moved to another control.
  useEffect(() => {
    if (saving || !refused.current) return;
    refused.current = false;
    if (document.activeElement === document.body) submit.current?.focus();
  }, [saving]);
  const installationId =
    settings?.installationId ||
    (chooseRepo ? installations?.[0]?.installation_id : undefined);

  const readSettings = useCallback(
    async (signal: AbortSignal) => {
      const value = await request<Status>(`/api/projects/${projectId}/repairs`);
      if (!signal.aborted) {
        revision.current = value.revision;
        setSettings(value.settings);
        setOriginal(value.settings);
      }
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
  const installationError = useRead(
    !chooseRepo ? undefined : readInstallations,
  );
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
  const repositoryError = useRead(!chooseRepo ? undefined : readRepositories);

  // All three reads supply the same form. Retry the failed ones together.
  const failures = [settingsError, installationError, repositoryError].filter(
    (failure) => failure !== null,
  );
  const firstFailure =
    failures.find((failure) => failure.status !== 403) ?? failures[0];

  const dirty = JSON.stringify(original) !== JSON.stringify(settings);
  useUnsavedChanges(inline && dirty && !saving);
  const update = (change: Partial<RepairSettings>) => {
    if (readOnly || lock.current) return;
    setSaved(false);
    setSettings((current) => current && { ...current, ...change });
  };

  const save = async () => {
    if (readOnly || !settings || lock.current) return;
    lock.current = true;
    const names = (items: string[]) =>
      items.map((item) => item.trim()).filter(Boolean);
    setSaving(true);
    setError("");
    try {
      const result = await request<Status>(
        `/api/projects/${projectId}/repairs`,
        "PUT",
        {
          ...settings,
          installationId,
          buildScript: settings.buildScript?.trim() || undefined,
          startScript: settings.startScript.trim(),
          checkScripts: names(settings.checkScripts),
          sourcePaths: names(settings.sourcePaths),
        },
        revision.current ? { "if-match": revision.current } : undefined,
      );
      onSaved();
      if (section) {
        revision.current = result.revision;
        setOriginal(result.settings);
        setSettings(result.settings);
        setSaved(true);
      } else onClose();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not save fix settings.",
      );
      refused.current = true;
    } finally {
      lock.current = false;
      setSaving(false);
    }
  };

  const repositoryOptions = [
    ...new Set([
      ...(settings?.repository ? [settings.repository] : []),
      ...repositories,
    ]),
  ];

  return (
    <SettingRoot
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogFrame
        id="project-fix-settings"
        title="Automatic fixes"
        description={
          section
            ? undefined
            : `For every agent in ${projectName || "this project"}.`
        }
        closeDisabled={saving}
        onClose={onClose}
        footer={
          readOnly || (inline && !dirty) ? undefined : (
            <>
              <Button
                type="button"
                variant="secondary"
                disabled={saving}
                onClick={
                  inline
                    ? () => {
                        setSettings(original);
                        setError("");
                      }
                    : onClose
                }
              >
                {inline ? "Discard" : "Cancel"}
              </Button>
              <Button
                type="submit"
                form="fix-settings-form"
                ref={submit}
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
        {readOnly && section && (
          <p className="hint">You have read-only access to these settings.</p>
        )}
        {saved && <p role="status">Changes saved.</p>}
        {confirm && settings && (
          <ConfirmDialog
            confirmation={{
              title: `Save fix settings for ${section === "fix-preferences" ? agentName : settings.repository || projectName}?`,
              description:
                section === "fix-preferences" &&
                agentId &&
                settings.agentRules?.[agentId] === "manual"
                  ? "Lux will only draft fixes you request for this agent. Other agents keep their settings."
                  : settings.enabled
                    ? `Each fix can run for up to ${settings.maxMinutes} minutes with a projected limit of $${(settings.maxCostCents / 100).toFixed(2)}. ${settings.manualOnly ? "Only requested fixes will run." : `Lux can start automatic drafts within the daily limit of ${settings.dailyLimit ?? 3}.`}`
                    : "Lux will stop accepting new fixes for this project.",
              action: "Save settings",
            }}
            close={(accepted) => {
              setConfirm(false);
              if (accepted) void save();
            }}
          />
        )}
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
        ) : readOnly && !section ? (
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
            onSubmit={(event) => {
              event.preventDefault();
              if (!readOnly && !saving) setConfirm(true);
            }}
          >
            <fieldset className="fix-settings" disabled={readOnly || saving}>
              {section === "review-merge" ? (
                <ReviewRules settings={settings} update={update} />
              ) : section === "fix-preferences" && agentId ? (
                <AgentRules
                  settings={settings}
                  update={update}
                  agentId={agentId}
                />
              ) : page === "main" ? (
                <>
                  <div className="fix-settings-group">
                    <SettingsList label="Draft fixes">
                      {section ? (
                        <>
                          <SettingsSwitch
                            label="Draft fixes automatically"
                            checked={settings.enabled && !settings.manualOnly}
                            onCheckedChange={(automatic) =>
                              update({
                                enabled: automatic || settings.enabled,
                                manualOnly: !automatic,
                              })
                            }
                          />
                          {(!settings.enabled || settings.manualOnly) && (
                            <SettingsSwitch
                              label="Allow manual requests"
                              checked={settings.enabled}
                              onCheckedChange={(enabled) =>
                                update({ enabled, manualOnly: true })
                              }
                            />
                          )}
                        </>
                      ) : (
                        <SettingsSwitch
                          label="Draft fixes"
                          checked={settings.enabled}
                          onCheckedChange={(enabled) => update({ enabled })}
                        />
                      )}
                    </SettingsList>
                    <p className="settings-list-note">
                      {section && !settings.enabled
                        ? "Draft fixes are off for every agent in this project."
                        : settings.manualOnly
                          ? "You can request a fix from a finding."
                          : "Lux can open a draft pull request for eligible bugs."}
                    </p>
                  </div>
                  <div className="fix-settings-group">
                    {!readOnly && installations && !installations.length ? (
                      <ConnectGithub
                        place="automatic"
                        state="off"
                        canConnect
                        action={
                          <LinkButton
                            variant="primary"
                            href={githubStart}
                            icon={<ServiceLogo service="github" />}
                          >
                            Choose repositories on GitHub
                          </LinkButton>
                        }
                      />
                    ) : null}
                    {(readOnly ||
                      !installations ||
                      !!installations.length ||
                      !section) && (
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
                        {(readOnly ||
                          !installations ||
                          !!installations.length) && (
                          <ControlRow label="Repository">
                            {readOnly ? (
                              settings.repository || "None"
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
                        )}
                        {!section && (
                          <SettingsRow
                            label="Build and checks"
                            value={
                              usesDefaults(settings) ? "Defaults" : "Custom"
                            }
                            onClick={() => setPage("build")}
                          />
                        )}
                      </SettingsList>
                    )}
                    <p className="settings-list-note">
                      {readOnly || !installations || installations.length
                        ? "Public repositories only. "
                        : null}
                      Fixes run in a hosted sandbox with no saved credentials.
                    </p>
                  </div>
                  {section && settings.enabled && (
                    <AutomaticRules settings={settings} update={update} />
                  )}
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
                    <p className="settings-list-note">Cost is projected.</p>
                  </div>
                </>
              ) : (
                <>
                  {!section && (
                    <div className="fix-settings-back">
                      <Button
                        type="button"
                        variant="ghost"
                        icon={<PreviousIcon />}
                        onClick={() => setPage("main")}
                      >
                        Back
                      </Button>
                      <h3>Build and checks</h3>
                    </div>
                  )}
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
                      Each check runs with npm run and must pass after the fix.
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
            </fieldset>
            {section === "fix-preferences" && run && !dirty && (
              <SettingsList>
                <SettingsRow
                  label="Run now"
                  value="Review settings"
                  onClick={run}
                />
              </SettingsList>
            )}
          </form>
        )}
      </DialogFrame>
    </SettingRoot>
  );
}
