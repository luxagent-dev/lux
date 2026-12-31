import type { RepairSettings } from "../src/repair-plan.ts";
import {
  effectiveFixRule,
  severityLabels,
  severityLevels,
  type FixChoice,
} from "../src/repair-rules.ts";
import {
  NativeSelect,
  SettingsList,
  SettingsRow,
  SettingsSwitch,
  Stepper,
} from "./ui.tsx";
import { PullStatus } from "./pull-status.tsx";
import type { ReactNode } from "react";

export function ControlRow({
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
type Fields = {
  settings: RepairSettings;
  update: (change: Partial<RepairSettings>) => void;
};

export function AutomaticRules({ settings, update }: Fields) {
  return (
    <>
      <div className="fix-settings-group">
        <h3>Eligible findings</h3>
        <SettingsList label="Eligible findings">
          {!settings.manualOnly && (
            <>
              <ControlRow label="Severity">
                <NativeSelect
                  aria-label="Severity"
                  value={settings.minimumSeverity ?? "low"}
                  onChange={(e) =>
                    update({
                      minimumSeverity: e.currentTarget
                        .value as RepairSettings["minimumSeverity"],
                    })
                  }
                >
                  {[...severityLevels].reverse().map((value) => (
                    <option key={value} value={value}>
                      {severityLabels[value]}
                    </option>
                  ))}
                </NativeSelect>
              </ControlRow>
              <ControlRow label="Bug type">
                <NativeSelect
                  aria-label="Bug type"
                  value={settings.findingType ?? ""}
                  onChange={(e) =>
                    update({
                      findingType: (e.currentTarget.value ||
                        undefined) as RepairSettings["findingType"],
                    })
                  }
                >
                  <option value="">All bugs</option>
                  <option value="new">New bugs</option>
                  <option value="regression">Returning bugs</option>
                </NativeSelect>
              </ControlRow>
            </>
          )}
          <SettingsRow label="Regression test" value="Required" />
        </SettingsList>
        <p className="settings-list-note">
          The same test must fail before the fix and pass afterward.
        </p>
      </div>
      {!settings.manualOnly && (
        <div className="fix-settings-group">
          <h3>Automatic drafts</h3>
          <SettingsList label="Automatic drafts">
            <ControlRow label="Daily limit">
              <Stepper
                label="Daily limit"
                value={settings.dailyLimit ?? 3}
                min={1}
                max={3}
                step={1}
                format={(n) => (n === 1 ? "1 fix" : n + " fixes")}
                onChange={(dailyLimit) => update({ dailyLimit })}
              />
            </ControlRow>
            <SettingsRow label="Concurrent fixes" value="One at a time" />
            <SettingsSwitch
              label="Limit daily spending"
              checked={settings.dailyBudgetCents !== undefined}
              onCheckedChange={(on) =>
                update({
                  dailyBudgetCents: on
                    ? settings.maxCostCents * (settings.dailyLimit ?? 3)
                    : undefined,
                })
              }
            />
            {settings.dailyBudgetCents !== undefined && (
              <ControlRow label="Daily budget">
                <Stepper
                  label="Daily budget"
                  value={settings.dailyBudgetCents}
                  min={25}
                  max={1500}
                  step={25}
                  format={(n) => "$" + (n / 100).toFixed(2)}
                  onChange={(dailyBudgetCents) => update({ dailyBudgetCents })}
                />
              </ControlRow>
            )}
          </SettingsList>
          <p className="settings-list-note">
            Attempts and projected costs from the last 24 hours count toward
            both limits. Lux waits for an idle workspace.
          </p>
          {settings.dailyBudgetCents !== undefined &&
            settings.dailyBudgetCents < settings.maxCostCents && (
              <p role="status">The daily budget is too low to start a fix.</p>
            )}
        </div>
      )}
    </>
  );
}

export function ReviewRules({ settings, update }: Fields) {
  return (
    <>
      <div className="fix-settings-group">
        <h3>Pull requests</h3>
        <SettingsList label="Pull requests">
          <SettingsRow
            label="Open fixes as"
            value={<PullStatus state="draft" />}
          />
          <SettingsRow label="Target branch" value="Repository default" />
          <SettingsRow label="Revisions" value="On request" />
          <ControlRow label="Version limit">
            <Stepper
              label="Version limit"
              value={settings.revisionLimit ?? 3}
              min={1}
              max={3}
              step={1}
              format={(n) => String(n)}
              onChange={(revisionLimit) => update({ revisionLimit })}
            />
          </ControlRow>
        </SettingsList>
        <p className="settings-list-note">
          The first draft and retries count toward the limit.
        </p>
      </div>
      <div className="fix-settings-group">
        <h3>Merging</h3>
        <SettingsList label="Merging">
          <SettingsRow label="Merge policy" value="Manual" />
          <SettingsRow label="Branch protection" value="Enforced by GitHub" />
        </SettingsList>
        <p className="settings-list-note">
          Review each new commit before merging. A merge can start a paid
          verification check.
        </p>
      </div>
    </>
  );
}

export function AgentRules({
  settings,
  update,
  agentId,
}: { agentId: string } & Fields) {
  const rule = effectiveFixRule(settings, agentId);
  return (
    <div className="fix-settings-group">
      <SettingsList label="Agent defaults">
        <SettingsRow
          label="Repository rule"
          value={
            !settings.enabled
              ? "Off"
              : settings.manualOnly
                ? "Manual only"
                : severityLabels[settings.minimumSeverity ?? "low"]
          }
        />
        {settings.enabled && !settings.manualOnly && (
          <ControlRow label="Automatic fixes">
            <NativeSelect
              aria-label="Automatic fixes"
              value={settings.agentRules?.[agentId] ?? ""}
              onChange={(event) => {
                const next = { ...settings.agentRules };
                if (event.currentTarget.value)
                  next[agentId] = event.currentTarget.value as FixChoice;
                else delete next[agentId];
                update({ agentRules: next });
              }}
            >
              <option value="">Use repository default</option>
              <option value="critical">Critical only</option>
              <option value="manual">Manual only</option>
            </NativeSelect>
          </ControlRow>
        )}
        <SettingsRow
          label="Effective rule"
          value={
            rule === "off"
              ? "Off"
              : rule === "manual"
                ? "Manual only"
                : severityLabels[rule]
          }
        />
      </SettingsList>
    </div>
  );
}
