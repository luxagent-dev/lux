import { useEffect, useRef, useState } from "react";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Button } from "@cloudflare/kumo/components/button";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { Input, InputArea } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import { DialogFrame } from "./ui.tsx";
import type { RequestFn } from "./model.ts";
import {
  allowedWorkspaceModels,
  type WorkspacePolicy,
  type WorkspacePolicyView,
} from "../src/workspace-policy-inputs.ts";
import { policyCapabilityRoles } from "../src/workspace-roles.ts";
import { workspaceRoleLabels } from "../src/workspace-roles.ts";
import { MODEL_IDS, MODELS, PROVIDERS } from "../src/models.ts";
import { EXECUTION_IDS, EXECUTIONS } from "../src/execution.ts";
const capabilities = {
  credentialRoles: "Credential management",
  exportRoles: "Evidence exports",
  spendingRoles: "Spending authorization",
} as const;
export function WorkspacePolicyDialog({
  request,
  close,
  refresh,
}: {
  request: RequestFn;
  close: () => void;
  refresh: () => Promise<void>;
}) {
  const errorRef = useRef<HTMLDivElement>(null);
  const [policy, setPolicy] = useState<WorkspacePolicyView>();
  const [origins, setOrigins] = useState("");
  const [search, setSearch] = useState("");
  const [phase, setPhase] = useState<"loading" | "ready" | "saving">("loading");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    let live = true;
    void request<WorkspacePolicyView>("/api/workspace/policy")
      .then((value) => {
        if (live) {
          setPolicy(value);
          setOrigins(value.origins?.join("\n") || "");
        }
      })
      .catch((cause) => {
        if (live) setError(cause.message);
      })
      .finally(() => {
        if (live) setPhase("ready");
      });
    return () => {
      live = false;
    };
  }, [request]);
  const edit = (changes: Partial<WorkspacePolicy>) => {
    if (policy) {
      setPolicy({ ...policy, ...changes });
      setSaved(false);
    }
  };
  const busy = phase !== "ready";
  useEffect(() => {
    if (error) errorRef.current?.scrollIntoView({ block: "nearest" });
  }, [error]);
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogFrame
        id="workspace-policy-dialog"
        title="Workspace security"
        onClose={close}
        wide
      >
        {error ? (
          <div ref={errorRef}>
            <Banner variant="error">{error}</Banner>
          </div>
        ) : null}
        {error.includes("Workspace policies changed") ? (
          <Button
            disabled={busy}
            onClick={() => {
              setPhase("loading");
              void request<WorkspacePolicyView>("/api/workspace/policy")
                .then((value) => {
                  setPolicy(value);
                  setOrigins(value.origins?.join("\n") || "");
                  setError("");
                  setSaved(false);
                  setSearch("");
                })
                .catch((cause) => setError(cause.message))
                .finally(() => setPhase("ready"));
            }}
          >
            Load latest policies
          </Button>
        ) : null}

        {policy ? (
          <form
            className="workspace-policy-form"
            onSubmit={(event) => {
              event.preventDefault();
              if (busy) return;
              setPhase("saving");
              setError("");
              setSaved(false);
              const { revision, ...settings } = policy;
              void request<WorkspacePolicyView>(
                "/api/workspace/policy",
                "PUT",
                {
                  ...settings,
                  expectedRevision: revision,
                  origins: origins.trim()
                    ? origins
                        .split("\n")
                        .map((value) => value.trim())
                        .filter(Boolean)
                    : null,
                },
              )
                .then(async (value) => {
                  setPolicy(value);
                  setOrigins(value.origins?.join("\n") || "");
                  await refresh();
                  setSaved(true);
                })
                .catch((cause) => setError(cause.message))
                .finally(() => setPhase("ready"));
            }}
          >
            <p>Applies to new runs and continuations.</p>
            <Checkbox.Group
              legend="Allowed providers"
              value={policy.providers || Object.keys(PROVIDERS)}
              onValueChange={(values) =>
                edit({
                  providers: Object.keys(PROVIDERS).filter((value) =>
                    values.includes(value),
                  ) as WorkspacePolicy["providers"],
                })
              }
            >
              {Object.entries(PROVIDERS).map(([value, label]) => (
                <Checkbox.Item
                  key={value}
                  value={value}
                  label={label}
                  disabled={busy}
                />
              ))}
            </Checkbox.Group>
            <Select
              label="Allowed models"
              value={policy.models ? "selected" : "all"}
              items={{
                all: "All supported models",
                selected: "Selected models",
              }}
              onValueChange={(value) =>
                edit({
                  models:
                    value === "all"
                      ? null
                      : policy.models || [
                          allowedWorkspaceModels(policy)[0] || MODEL_IDS[0],
                        ],
                })
              }
              disabled={busy}
            />
            {policy.models ? (
              <>
                <Input
                  label="Find models"
                  value={search}
                  onValueChange={setSearch}
                  disabled={busy}
                />
                <div className="policy-model-list">
                  <Checkbox.Group
                    legend="Models"
                    value={policy.models}
                    onValueChange={(values) =>
                      edit({
                        models: MODEL_IDS.filter((value) =>
                          values.includes(value),
                        ),
                      })
                    }
                  >
                    {MODEL_IDS.filter((id) =>
                      `${id} ${MODELS[id].name}`
                        .toLowerCase()
                        .includes(search.toLowerCase()),
                    ).map((id) => (
                      <Checkbox.Item
                        key={id}
                        value={id}
                        label={MODELS[id].name}
                        disabled={busy}
                      />
                    ))}
                  </Checkbox.Group>
                </div>
              </>
            ) : null}
            <Checkbox.Group
              legend="Allowed execution environments"
              value={policy.executions || [...EXECUTION_IDS]}
              onValueChange={(values) =>
                edit({
                  executions: EXECUTION_IDS.filter((value) =>
                    values.includes(value),
                  ),
                })
              }
            >
              {EXECUTION_IDS.map((value) => (
                <Checkbox.Item
                  key={value}
                  value={value}
                  label={EXECUTIONS[value]}
                  disabled={busy}
                />
              ))}
            </Checkbox.Group>
            <InputArea
              label="Allowed target origins"
              description="One origin per line. Leave blank to allow any target origin."
              value={origins}
              onValueChange={(value) => {
                setOrigins(value);
                setSaved(false);
              }}
              rows={3}
              maxLength={25000}
              disabled={busy}
            />
            <details>
              <summary>Administrative permissions</summary>
              <div className="policy-permissions">
                {(
                  Object.keys(capabilities) as (keyof typeof capabilities)[]
                ).map((field) => (
                  <Checkbox.Group
                    key={field}
                    legend={capabilities[field]}
                    value={policy[field]}
                    onValueChange={(values) =>
                      edit({
                        [field]: policyCapabilityRoles[field].filter((role) =>
                          values.includes(role),
                        ),
                      })
                    }
                  >
                    {policyCapabilityRoles[field].map((role) => (
                      <Checkbox.Item
                        key={role}
                        value={role}
                        label={workspaceRoleLabels[role]}
                        disabled={busy}
                      />
                    ))}
                  </Checkbox.Group>
                ))}
              </div>
            </details>
            <div className="actions">
              <Button type="submit" disabled={busy}>
                Save security policies
              </Button>
              {saved ? <p role="status">Security policies saved.</p> : null}
            </div>
          </form>
        ) : (
          <p role="status">
            {phase === "loading"
              ? "Loading security policies…"
              : "Security policies are unavailable."}
          </p>
        )}
      </DialogFrame>
    </Dialog.Root>
  );
}
