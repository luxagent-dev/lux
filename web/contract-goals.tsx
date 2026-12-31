import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { Input, InputArea } from "@cloudflare/kumo/components/input";
import type { ContractExpectation } from "../src/domain.ts";
import {
  importOpenApi,
  importWorkflow,
  type ImportedContract,
} from "../src/product-contracts.ts";
import { Button } from "./arc/button.tsx";
import { FileDrop } from "./file-drop.tsx";
import { Disclosure } from "./ui.tsx";

const MAX_BYTES = 1_000_000;

/** An import someone has not added yet. It outlives the panel it is shown in. */
export type ContractImport = {
  preview?: ImportedContract;
  chosen: number[];
  error: string;
  workflowName: string;
  workflowText: string;
};
export const emptyContractImport: ContractImport = {
  chosen: [],
  error: "",
  workflowName: "",
  workflowText: "",
};

export function ContractGoals({
  value,
  change,
  saved,
  add,
  remove,
}: {
  value: ContractImport;
  change: (patch: Partial<ContractImport>) => void;
  saved: ContractExpectation[];
  /** Adds the chosen goals, or says why it can't. */
  add: (goals: ContractExpectation[]) => string | undefined;
  remove: (index: number) => void;
}) {
  const { preview, chosen, error, workflowName, workflowText } = value;
  const show = (read: () => ImportedContract, fallback: string) => {
    try {
      const preview = read();
      change({
        preview,
        chosen: preview.expectations.slice(0, 100).map((_, index) => index),
        error: "",
      });
    } catch (cause) {
      change({
        preview: undefined,
        error: cause instanceof Error ? cause.message : fallback,
      });
    }
  };
  const read = async (files: File[]) => {
    const file = files[0]!;
    if (files.length > 1)
      return change({ error: "Add one OpenAPI file at a time." });
    if (!/\.(json|ya?ml)$/i.test(file.name))
      return change({ error: `${file.name} is not a JSON or YAML file.` });
    if (file.size > MAX_BYTES)
      return change({ error: `${file.name} is over 1 MB.` });
    const unread = "Could not read the OpenAPI file.";
    const text = await file.text().catch(() => undefined);
    if (text === undefined) return change({ error: unread });
    show(() => importOpenApi(text, file.name), unread);
  };
  return (
    <>
      <FileDrop
        label="OpenAPI file"
        title="Drop an OpenAPI file or browse"
        hint="JSON or YAML, up to 1 MB"
        accept=".json,.yaml,.yml,application/json,text/yaml"
        full={Boolean(preview)}
        add={(files) => void read(files)}
      />
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {preview ? (
        <>
          <div className="contract-goals">
            <h3>{preview.expectations.length} goals found</h3>
            {preview.expectations.length > 100 ? (
              <p className="hint">
                The first 100 goals are selected. Select up to 100 for one
                agent.
              </p>
            ) : null}
            {preview.expectations.map((item, index) => (
              <Checkbox
                key={`${item.source.location}-${index}`}
                label={`${item.method} ${item.path}: ${item.goal}. ${item.expected} Source: ${item.source.name}, ${item.source.location}`}
                checked={chosen.includes(index)}
                onCheckedChange={(checked) =>
                  change({
                    chosen: checked
                      ? [...chosen, index]
                      : chosen.filter((value) => value !== index),
                  })
                }
              />
            ))}
          </div>
          <div className="contract-actions">
            <Button
              onClick={() =>
                change({ preview: undefined, chosen: [], error: "" })
              }
            >
              Cancel import
            </Button>
            <Button
              variant="primary"
              disabled={!chosen.length}
              onClick={() => {
                const problem = add(
                  chosen.map((index) => preview.expectations[index]!),
                );
                change(
                  problem
                    ? { error: problem }
                    : { preview: undefined, chosen: [], error: "" },
                );
              }}
            >
              Add selected goals
            </Button>
          </div>
        </>
      ) : (
        <Disclosure label="Write a workflow instead">
          <div className="contract-workflow">
            <Input
              label="Workflow source name"
              maxLength={200}
              value={workflowName}
              onValueChange={(workflowName) => change({ workflowName })}
              placeholder="Account sign-in guide"
            />
            <InputArea
              label="Documented workflow"
              rows={4}
              value={workflowText}
              onValueChange={(workflowText) => change({ workflowText })}
              placeholder={
                "Scope: POST /session\nGoal: Sign in with the test account\nExpected: HTTP 200 and a session cookie"
              }
            />
            <Button
              onClick={() =>
                show(
                  () => importWorkflow(workflowText, workflowName),
                  "Could not read the workflow.",
                )
              }
            >
              Preview workflow goals
            </Button>
          </div>
        </Disclosure>
      )}
      {saved.length ? (
        <div className="contract-goals">
          <h3>Saved goals</h3>
          {saved.map((item, index) => (
            <div
              className="contract-goal"
              key={`${item.source.name}-${item.source.location}-${index}`}
            >
              <p>
                <strong>
                  {item.method} {item.path}: {item.goal}
                </strong>
                <br />
                {item.expected}
                <br />
                <small>
                  Source: {item.source.name}, {item.source.location}
                </small>
              </p>
              <Button
                variant="ghost"
                size="sm"
                aria-label={`Remove goal ${item.goal}`}
                onClick={() => remove(index)}
              >
                Remove
              </Button>
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}
