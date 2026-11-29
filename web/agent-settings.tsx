import { ProviderKeySelect } from "./provider-key-select.tsx";
import { useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "@cloudflare/kumo/components/input";
import {
  DEFAULT_MODEL,
  MODEL_IDS,
  MODELS,
  modelRates,
  modelProvider,
  type ModelId,
} from "../src/models.ts";
import { EXECUTION_IDS, EXECUTIONS, type Execution } from "../src/execution.ts";
import type { Agent } from "../src/domain.ts";
import type { RequestFn } from "./model.ts";
import { DialogFrame } from "./ui.tsx";

type SaveState = { phase: "editing"; error?: string } | { phase: "saving" };
export function AgentSettingsDialog({
  agent,
  hosted = true,
  disabled,
  request,
  saved,
  close,
}: {
  agent: Agent;
  hosted?: boolean;
  disabled: boolean;
  request: RequestFn;
  saved: () => Promise<void>;
  close: () => void;
}) {
  const [original] = useState(agent);
  const [model, setModel] = useState<ModelId>(agent.model || DEFAULT_MODEL);
  const [providerKeyId, setProviderKeyId] = useState<string | null>(
    agent.providerKeyId || null,
  );
  const [execution, setExecution] = useState<Execution>(
    agent.execution || "openai_hosted",
  );
  const [budget, setBudget] = useState((agent.maxCostCents / 100).toFixed(2));
  const [state, setState] = useState<SaveState>({ phase: "editing" });
  const saving = state.phase === "saving";
  const blocked = disabled || saving;
  const closeEditor = () => {
    if (!saving) close();
  };
  return (
    <Dialog.Root
      open
      disablePointerDismissal={saving}
      onOpenChange={(open) => {
        if (!open) closeEditor();
      }}
    >
      <DialogFrame
        id="agent-settings"
        title="Agent settings"
        onClose={closeEditor}
        closeDisabled={saving}
        footer={
          <>
            <Button variant="secondary" disabled={saving} onClick={closeEditor}>
              Cancel
            </Button>
            <Button
              className="primary-action"
              type="submit"
              form="agent-settings-form"
              disabled={blocked}
            >
              {saving ? "Saving…" : "Save settings"}
            </Button>
          </>
        }
      >
        <form
          id="agent-settings-form"
          onSubmit={async (event) => {
            event.preventDefault();
            if (blocked) return;
            setState({ phase: "saving" });
            try {
              const current = await request<Agent>(`/api/agents/${agent.id}`);
              await request(`/api/agents/${agent.id}`, "PUT", {
                ...current,
                providerKeyId,
                ...(model !== original.model ? { model } : {}),
                ...(execution !== original.execution ? { execution } : {}),
                ...(Math.round(Number(budget) * 100) !== original.maxCostCents
                  ? { maxCostCents: Math.round(Number(budget) * 100) }
                  : {}),
              });
              await saved();
              close();
            } catch (cause) {
              setState({
                phase: "editing",
                error:
                  cause instanceof Error
                    ? cause.message
                    : "Could not save agent settings.",
              });
            }
          }}
        >
          <label className="model-choice">
            Model
            <select
              aria-label="Model"
              value={model}
              disabled={blocked}
              onChange={(event) => {
                const next = event.target.value as ModelId;
                if (modelProvider(next) !== modelProvider(model))
                  setProviderKeyId(null);
                setModel(next);
              }}
            >
              {MODEL_IDS.map((id) => (
                <option key={id} value={id}>
                  {MODELS[id].name}
                </option>
              ))}
            </select>
          </label>
          {hosted ? (
            <ProviderKeySelect
              model={model}
              value={providerKeyId}
              change={setProviderKeyId}
              request={request}
              disabled={blocked}
            />
          ) : null}
          <label className="model-choice">
            Execution
            <select
              aria-label="Execution"
              value={execution}
              disabled={blocked}
              onChange={(event) =>
                setExecution(event.target.value as Execution)
              }
            >
              {EXECUTION_IDS.map((id) => (
                <option key={id} value={id}>
                  {EXECUTIONS[id]}
                </option>
              ))}
            </select>
          </label>
          <Input
            label="Projected cost limit (USD)"
            type="number"
            min="0.01"
            max="1000"
            step="0.01"
            required
            value={budget}
            disabled={blocked}
            onChange={(event) => setBudget(event.target.value)}
          />
          {disabled ? (
            <p className="hint">
              Settings cannot change while a run is active.
            </p>
          ) : null}
          <p className="hint">
            {execution === "local_worker"
              ? "Requires a local Lux instance with Podman. Model usage is billed to your provider account."
              : "Your provider bills model and sandbox usage to your key."}
          </p>
          <details className="agent-model-rates">
            <summary>Model rates</summary>
            <p className="hint">
              ${modelRates(model).input / 1000000} input and $
              {modelRates(model).output / 1000000} output per million tokens.
            </p>
            {MODELS[model].pricingNote ? (
              <p className="hint">{MODELS[model].pricingNote}.</p>
            ) : null}
          </details>
          {state.phase === "editing" && state.error ? (
            <div role="alert" className="error-text">
              <p>{state.error}</p>
            </div>
          ) : null}
        </form>
      </DialogFrame>
    </Dialog.Root>
  );
}
