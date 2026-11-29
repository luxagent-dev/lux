"use client";
import { COST_LIMIT_NOTICE, runDuration } from "../src/run-cost-copy.ts";

import { useState, type FormEvent } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input, InputArea } from "@cloudflare/kumo/components/input";
import type { Agent, ProjectInput } from "../src/domain.ts";
import type { SoftwarePlan } from "../src/software-plan.ts";
import { softwareSecretName } from "../src/software-secret.ts";
import type { RequestFn } from "./model.ts";
import { DialogFrame } from "./ui.tsx";

type Proposal = {
  prompt: string;
  project: ProjectInput;
  agent: {
    name: string;
    task: string;
    role: string;
    rules: {
      path: string;
      methods: string[];
      purpose: string;
      effect: string;
    }[];
    software?: SoftwarePlan;
    mode: "first";
    maxFindings: number;
    maxMinutes: number;
    maxActions: number;
    maxCostCents: number;
    intervalMinutes: number;
  };
};

export function QuickStart({
  request,
  refresh,
  start,
  manual,
  modal,
}: {
  request: RequestFn;
  refresh: () => Promise<void>;
  start: (agentId: string) => void;
  modal?: { open: boolean; onOpenChange: (open: boolean) => void };
  // Opens the existing full agent form.
  manual?: () => void;
}) {
  const [prompt, setPrompt] = useState("");
  const [proposal, setProposal] = useState<Proposal>();
  const [values, setValues] = useState<Record<string, string>>({});
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");

  async function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (working) return;
    setWorking(true);
    setError("");
    try {
      setProposal(
        await request<Proposal>("/api/quickstart/plan", "POST", { prompt }),
      );
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Lux could not prepare this test.",
      );
    } finally {
      setWorking(false);
    }
  }

  async function approve() {
    if (!proposal || working) return;
    setWorking(true);
    setError("");
    try {
      const saved = await request<{ agent: Agent }>(
        "/api/quickstart/approve",
        "POST",
        {
          project: proposal.project,
          agent: proposal.agent,
          credentials: (proposal.agent.software?.credentials ?? []).map(
            (item) => ({
              name: softwareSecretName(item.variable),
              value: values[item.variable],
            }),
          ),
        },
      );
      await refresh();
      setProposal(undefined);
      setPrompt("");
      setValues({});
      modal?.onOpenChange(false);
      start(saved.agent.id);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Lux could not save this test.",
      );
    } finally {
      setWorking(false);
    }
  }

  const closePrompt = () => {
    if (!working) modal?.onOpenChange(false);
  };
  const closeReview = () => {
    if (!working) setProposal(undefined);
  };
  const form = (
    <section
      className={modal ? "quickstart-dialog-content" : "quickstart-card"}
      aria-label="Start a test from context"
    >
      <form onSubmit={prepare}>
        <InputArea
          label="What should Lux test?"
          value={prompt}
          onValueChange={setPrompt}
          required
          rows={3}
          maxLength={11_500}
          placeholder="https://example.com"
        />
        <div className="quickstart-actions">
          <Button type="submit" className="primary-action" disabled={working}>
            {working ? "Preparing test…" : "Prepare test"}
          </Button>
          {manual ? (
            <Button
              id={modal ? undefined : "new-agent"}
              variant="ghost"
              onClick={manual}
              disabled={working}
            >
              Set up manually
            </Button>
          ) : null}
        </div>
      </form>
      {error && !proposal ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
  return (
    <>
      {modal ? (
        <Dialog.Root
          open={modal.open && !proposal}
          onOpenChange={(open) => {
            if (!open) closePrompt();
          }}
        >
          <DialogFrame
            id="quickstart-create"
            title="Create agent"
            onClose={closePrompt}
            closeDisabled={working}
          >
            {form}
          </DialogFrame>
        </Dialog.Root>
      ) : (
        form
      )}
      {proposal ? (
        <Dialog.Root
          open
          onOpenChange={(open) => {
            if (!open && !working) setProposal(undefined);
          }}
        >
          <DialogFrame
            id="quickstart-review"
            title="Review test plan"
            description={proposal.project.origin}
            onClose={closeReview}
            closeDisabled={working}
            wide
            footer={
              <>
                <Button
                  variant="secondary"
                  onClick={() => setProposal(undefined)}
                  disabled={working}
                >
                  Cancel
                </Button>
                <Button
                  className="primary-action"
                  onClick={() => void approve()}
                  disabled={
                    working ||
                    (proposal.agent.software?.credentials.some(
                      (item) => !values[item.variable],
                    ) ??
                      false)
                  }
                >
                  {working ? "Saving test…" : "Start run"}
                </Button>
              </>
            }
          >
            <div className="quickstart-plan">
              <p>
                <strong>Test:</strong> {proposal.agent.name}
              </p>
              <p>
                <strong>Assignment:</strong> {proposal.agent.task}
              </p>
              <p>
                <strong>Web scope:</strong> {proposal.project.origin}
              </p>
              {proposal.project.references.length ? (
                <p>
                  <strong>References:</strong>{" "}
                  {proposal.project.references.join(", ")}
                </p>
              ) : null}
              <p>
                <strong>Projected cost limit:</strong> $
                {(proposal.agent.maxCostCents / 100).toFixed(2)}
              </p>
              <p>{COST_LIMIT_NOTICE}</p>
              <p>
                <strong>Time limit:</strong>{" "}
                {runDuration(proposal.agent.maxMinutes)}
              </p>
              {proposal.agent.software ? (
                <>
                  <p>
                    <strong>Install in a temporary computer:</strong>{" "}
                    {proposal.agent.software.packages
                      .map((item) => `${item.name}@${item.version}`)
                      .join(", ")}
                  </p>
                  {proposal.agent.software.setup.length ? (
                    <div>
                      <strong>Setup commands:</strong>
                      <ul>
                        {proposal.agent.software.setup.map((step, index) => (
                          <li key={index}>
                            <code>
                              {[step.program, ...step.args].join(" ")}
                            </code>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                  <div>
                    <strong>Allowed test commands:</strong>
                    <ul>
                      {proposal.agent.software.commands.map(
                        (command, index) => (
                          <li key={index}>
                            <code>
                              {[command.program, ...command.prefix].join(" ")} …
                            </code>{" "}
                            — {command.purpose}
                          </li>
                        ),
                      )}
                    </ul>
                  </div>
                  <p>
                    Installed software can contact the public Internet. Approve
                    only software and commands you trust. It runs in an isolated
                    worker for this run, but it can inspect that worker.
                  </p>
                  {proposal.agent.software.credentials.map((item) => (
                    <Input
                      key={item.variable}
                      label={item.label}
                      type="password"
                      required
                      autoComplete="off"
                      value={values[item.variable] || ""}
                      onValueChange={(value) =>
                        setValues((current) => ({
                          ...current,
                          [item.variable]: value,
                        }))
                      }
                      description="Lux stores this value securely and sends it to approved test commands. Installed software may transmit it."
                    />
                  ))}
                </>
              ) : (
                <p>
                  Lux will use browser and HTTP actions. No software will be
                  installed.
                </p>
              )}
              {error ? (
                <p className="form-error" role="alert">
                  {error}
                </p>
              ) : null}
            </div>
          </DialogFrame>
        </Dialog.Root>
      ) : null}
    </>
  );
}
