import { useState } from "react";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import type { Agent } from "../src/domain.ts";
import type { RequestFn } from "./model.ts";
import { DialogFrame } from "./dialog/dialog.tsx";

export function RegressionSettingsDialog({
  agent,
  request,
  refresh,
  close,
}: {
  agent: Agent;
  request: RequestFn;
  refresh: () => Promise<void>;
  close: () => void;
}) {
  const [name, setName] = useState(agent.name);
  const [scheduled, setScheduled] = useState(agent.intervalMinutes > 0);
  const [interval, setInterval] = useState(String(agent.intervalMinutes || 60));
  const [count, setCount] = useState(String(agent.maxScheduledRuns || 10));
  const [minutes, setMinutes] = useState(String(agent.maxMinutes));
  const [cost, setCost] = useState(String(agent.maxCostCents / 100));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !saving) close();
      }}
    >
      <DialogFrame
        id="regression-settings"
        title="Regression test settings"
        onClose={close}
      >
        <form
          className="options-panel"
          onSubmit={async (event) => {
            event.preventDefault();
            setSaving(true);
            setError("");
            try {
              await request(`/api/regressions/${agent.id}`, "PUT", {
                name,
                intervalMinutes: scheduled ? Number(interval) : 0,
                maxScheduledRuns: Number(count),
                maxMinutes: Number(minutes),
                maxCostCents: Math.round(Number(cost) * 100),
              });
              await refresh();
              close();
            } catch (cause) {
              setError(
                cause instanceof Error
                  ? cause.message
                  : "Could not save the test.",
              );
            } finally {
              setSaving(false);
            }
          }}
        >
          <Input
            label="Test name"
            value={name}
            onValueChange={setName}
            required
            maxLength={200}
          />
          <Input
            label="Time limit in minutes"
            type="number"
            min={1}
            max={10}
            required
            value={minutes}
            onValueChange={setMinutes}
          />
          <Input
            label="Projected cost limit in dollars"
            type="number"
            min={0.01}
            max={1000}
            step={0.01}
            required
            value={cost}
            onValueChange={setCost}
          />
          <Checkbox
            label="Run on a schedule"
            checked={scheduled}
            onCheckedChange={(value) => setScheduled(value)}
          />
          {scheduled ? (
            <>
              <Input
                label="Interval in minutes"
                type="number"
                min={1}
                max={10080}
                required
                value={interval}
                onValueChange={setInterval}
              />
              <Input
                label="Total scheduled run limit"
                type="number"
                min={1}
                max={1000}
                required
                value={count}
                onValueChange={setCount}
              />
              <p>
                {agent.scheduledRunsTotal || 0} scheduled runs used. Saving
                keeps this count.
              </p>
            </>
          ) : null}
          {error ? (
            <p role="alert" className="form-error">
              {error}
            </p>
          ) : null}
          <Button type="submit" disabled={saving}>
            {saving ? "Saving" : "Save test"}
          </Button>
        </form>
      </DialogFrame>
    </Dialog.Root>
  );
}
