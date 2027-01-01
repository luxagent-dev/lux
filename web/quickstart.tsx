"use client";
import { COST_LIMIT_NOTICE, runDuration } from "../src/run-cost-copy.ts";

import { useRef, useState, type FormEvent } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input, InputArea } from "@cloudflare/kumo/components/input";
import type { Agent, ProjectInput } from "../src/domain.ts";
import type { SoftwarePlan } from "../src/software-plan.ts";
import { softwareSecretName } from "../src/software-secret.ts";
import { projectRepository } from "../src/repository-address.ts";
import type { RequestFn } from "./model.ts";
import { focusAfterKey } from "./ui.tsx";
import { DialogFrame } from "./dialog/dialog.tsx";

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
    branch?: string | null;
    mode: "first";
    maxFindings: number;
    maxMinutes: number;
    maxCostCents: number;
    intervalMinutes: number;
  };
};

// Starting points for a blank prompt. Each one reads as a customer's goal.
const EXAMPLES = [
  "Sign up, then change the account email",
  "Open every link in the guides",
  "Add an item to the cart and check out",
];

const hasUrl = (value: string) => /https?:\/\/\S/.test(value);
const urlOrigin = (value: string) => {
  const url = /https?:\/\/[^\s<>"']+/.exec(value)?.[0] ?? "";
  return URL.canParse(url) ? new URL(url).origin : undefined;
};
const siteLabel = (origin: string) => {
  try {
    return projectRepository({ origin }) ?? new URL(origin).host;
  } catch {
    return origin;
  }
};

// Plans a test from a prompt that names a URL, then shows the plan for
// approval before the first run.
function useTestPlan({
  request,
  refresh,
  start,
  onApproved,
}: {
  request: RequestFn;
  refresh: () => Promise<void>;
  start: (agent: Agent) => void;
  onApproved: () => void;
}) {
  const [proposal, setProposal] = useState<Proposal>();
  const [values, setValues] = useState<Record<string, string>>({});
  const [name, setName] = useState("");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");

  async function prepare(prompt: string) {
    if (working) return;
    setWorking(true);
    setError("");
    try {
      const planned = await request<Proposal>("/api/quickstart/plan", "POST", {
        prompt,
      });
      setName(planned.agent.name);
      setProposal(planned);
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
          agent: {
            ...proposal.agent,
            name: name.trim() || proposal.agent.name,
          },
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
      setValues({});
      onApproved();
      start(saved.agent);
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

  const closeReview = () => {
    if (!working) setProposal(undefined);
  };
  const repository = proposal && projectRepository(proposal.project);
  const review = proposal ? (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !working) setProposal(undefined);
      }}
    >
      <DialogFrame
        id="quickstart-review"
        title="Review test plan"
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
          <Input
            label="Name"
            value={name}
            onValueChange={setName}
            maxLength={200}
            required
          />
          <div className="quickstart-task">
            <span>Task</span>
            <p>{proposal.agent.task}</p>
          </div>
          <dl className="quickstart-facts">
            <div>
              <dt>{repository ? "Reads" : "Stays on"}</dt>
              <dd>{siteLabel(proposal.project.origin)}</dd>
              {repository ? (
                <dd className="quickstart-fact-note">
                  {proposal.agent.branch
                    ? `Branch ${proposal.agent.branch}`
                    : "Default branch"}
                </dd>
              ) : null}
              {proposal.project.references.length > 1 ? (
                <dd className="quickstart-fact-note">
                  Reads {proposal.project.references.length - 1} more{" "}
                  {proposal.project.references.length === 2
                    ? "reference"
                    : "references"}
                </dd>
              ) : null}
            </div>
            <div>
              <dt>Limits</dt>
              <dd>
                ${(proposal.agent.maxCostCents / 100).toFixed(2)} or{" "}
                {runDuration(proposal.agent.maxMinutes)}
              </dd>
              <dd className="quickstart-fact-note">{COST_LIMIT_NOTICE}</dd>
            </div>
            <div>
              <dt>Uses</dt>
              <dd>
                {repository
                  ? "The code, without running it"
                  : proposal.agent.software
                    ? "Browser, HTTP, and installed software"
                    : "Browser and HTTP"}
              </dd>
              {proposal.agent.software || repository ? null : (
                <dd className="quickstart-fact-note">
                  No software is installed
                </dd>
              )}
            </div>
          </dl>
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
                        <code>{[step.program, ...step.args].join(" ")}</code>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              <div>
                <strong>Allowed test commands:</strong>
                <ul>
                  {proposal.agent.software.commands.map((command, index) => (
                    <li key={index}>
                      <code>
                        {[command.program, ...command.prefix].join(" ")} …
                      </code>{" "}
                      — {command.purpose}
                    </li>
                  ))}
                </ul>
              </div>
              <p>
                Installed software can contact the public Internet. Approve only
                software and commands you trust. It runs in an isolated worker
                for this run, but it can inspect that worker.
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
          ) : null}
          {error ? (
            <p className="form-error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      </DialogFrame>
    </Dialog.Root>
  ) : null;
  return { prepare, working, error, proposal, review };
}

/** Asks what to test in a running app. Workspaces that have one can open it. */
export function QuickStart({
  request,
  refresh,
  start,
  manual,
  close,
  sites,
}: {
  request: RequestFn;
  // Origins of the workspace's apps. Choosing one adds its URL to the prompt.
  sites: string[];
  refresh: () => Promise<void>;
  start: (agent: Agent) => void;
  close: () => void;
  // Opens the full agent form, with what was written and chosen here.
  manual: (draft: { task: string; origin?: string }) => void;
}) {
  const [prompt, setPrompt] = useState("");
  const promptField = useRef<HTMLTextAreaElement>(null);
  const [site, setSite] = useState<string>();
  const plan = useTestPlan({ request, refresh, start, onApproved: close });
  const { working, error, proposal } = plan;

  function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void plan.prepare(
      site && !hasUrl(prompt) ? `${site} ${prompt}`.trim() : prompt,
    );
  }

  const closePrompt = () => {
    if (!working) close();
  };
  const form = (
    <section
      className="quickstart-dialog-content"
      aria-label="Start a test from context"
    >
      <form id="quickstart-form" onSubmit={prepare}>
        <InputArea
          ref={promptField}
          label="What should Lux test?"
          value={prompt}
          onValueChange={setPrompt}
          required
          rows={4}
          maxLength={11_500}
          placeholder={
            sites.length
              ? "Describe what a customer does, or paste a URL"
              : "Paste a URL and describe what a customer does"
          }
        />
        {prompt.trim() ? null : (
          <div
            className="quickstart-choices"
            role="group"
            aria-label="Examples"
          >
            <span>Examples</span>
            <div className="quickstart-chips">
              {EXAMPLES.map((example) => (
                <Button
                  key={example}
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    setPrompt(example);
                    // The examples go away once there is a prompt.
                    focusAfterKey(promptField.current);
                  }}
                >
                  {example}
                </Button>
              ))}
            </div>
          </div>
        )}
        {sites.length ? (
          <div className="quickstart-choices" role="group" aria-label="Site">
            <span>Site</span>
            <div className="quickstart-chips">
              {sites.map((origin) => (
                <Button
                  key={origin}
                  size="sm"
                  variant="secondary"
                  aria-pressed={site === origin}
                  disabled={hasUrl(prompt)}
                  onClick={() =>
                    setSite((current) =>
                      current === origin ? undefined : origin,
                    )
                  }
                >
                  {siteLabel(origin)}
                </Button>
              ))}
            </div>
          </div>
        ) : null}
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
      <Dialog.Root
        open={!proposal}
        onOpenChange={(open) => {
          if (!open) closePrompt();
        }}
      >
        <DialogFrame
          id="quickstart-create"
          title="Test an app"
          onClose={closePrompt}
          closeDisabled={working}
          wide
          footer={
            <>
              <Button
                className="quickstart-manual"
                variant="ghost"
                onClick={() =>
                  manual({
                    task: prompt.trim(),
                    origin: hasUrl(prompt) ? urlOrigin(prompt) : site,
                  })
                }
                disabled={working}
              >
                Set up manually
              </Button>
              <Button
                type="submit"
                form="quickstart-form"
                className="primary-action"
                disabled={working}
              >
                {working ? "Preparing test…" : "Prepare test"}
              </Button>
            </>
          }
        >
          {form}
        </DialogFrame>
      </Dialog.Root>
      {plan.review}
    </>
  );
}
