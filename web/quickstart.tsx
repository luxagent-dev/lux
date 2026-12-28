"use client";
import { COST_LIMIT_NOTICE, runDuration } from "../src/run-cost-copy.ts";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input, InputArea } from "@cloudflare/kumo/components/input";
import type { Agent, ProjectInput } from "../src/domain.ts";
import type { SoftwarePlan } from "../src/software-plan.ts";
import { softwareSecretName } from "../src/software-secret.ts";
import { projectRepository } from "../src/repository-address.ts";
import type { RequestFn } from "./model.ts";
import { DialogFrame, focusAfterKey } from "./ui.tsx";
import { ArrowRightIcon, GlobeIcon, PullRequestIcon } from "./icons.tsx";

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
const siteLabel = (origin: string) => {
  try {
    return projectRepository({ origin }) ?? new URL(origin).host;
  } catch {
    return origin;
  }
};

// Plans a test from a prompt that names a URL, then shows the plan for
// approval before the first run. Shared by every quick-start entry point.
function useTestPlan({
  request,
  refresh,
  start,
  onApproved,
}: {
  request: RequestFn;
  refresh: () => Promise<void>;
  start: (agentId: string) => void;
  onApproved?: () => void;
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
      onApproved?.();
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

export function QuickStart({
  request,
  refresh,
  start,
  manual,
  modal,
  sites = [],
}: {
  request: RequestFn;
  // Origins of the workspace's sites. Choosing one adds its URL to the prompt.
  sites?: string[];
  refresh: () => Promise<void>;
  start: (agentId: string) => void;
  modal?: { open: boolean; onOpenChange: (open: boolean) => void };
  // Opens the existing full agent form.
  manual?: () => void;
}) {
  const [prompt, setPrompt] = useState("");
  const promptField = useRef<HTMLTextAreaElement>(null);
  const [site, setSite] = useState<string>();
  const plan = useTestPlan({
    request,
    refresh,
    start,
    onApproved: () => {
      setPrompt("");
      setSite(undefined);
      modal?.onOpenChange(false);
    },
  });
  const { working, error, proposal } = plan;

  function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void plan.prepare(
      site && !hasUrl(prompt) ? `${site} ${prompt}`.trim() : prompt,
    );
  }

  const closePrompt = () => {
    if (!working) modal?.onOpenChange(false);
  };
  const submit = (
    <Button
      type="submit"
      form="quickstart-form"
      className="primary-action"
      disabled={working}
    >
      {working ? "Preparing test…" : "Prepare test"}
    </Button>
  );
  const manualButton = manual ? (
    <Button
      id={modal ? undefined : "new-agent"}
      className="quickstart-manual"
      variant="ghost"
      onClick={manual}
      disabled={working}
    >
      Set up manually
    </Button>
  ) : null;
  const form = (
    <section
      className={modal ? "quickstart-dialog-content" : "quickstart-card"}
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
        {modal ? null : (
          <div className="quickstart-actions">
            {submit}
            {manualButton}
          </div>
        )}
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
            wide
            footer={
              <>
                {manualButton}
                {submit}
              </>
            }
          >
            {form}
          </DialogFrame>
        </Dialog.Root>
      ) : (
        form
      )}
      {plan.review}
    </>
  );
}

// Accepts "example.com" as well as a full address.
const appAddress = (value: string) => {
  const text = value.trim();
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(text)
    ? text
    : `https://${text}`;
  try {
    const url = new URL(candidate);
    return /^https?:$/.test(url.protocol) && url.hostname.includes(".")
      ? url.href.replace(/\/$/, "")
      : undefined;
  } catch {
    return undefined;
  }
};

// The Findings page before a workspace has any agent: one address starts a
// planned first test, and an example shows what a finished fix looks like.
export function FirstTest({
  request,
  refresh,
  start,
}: {
  request: RequestFn;
  refresh: () => Promise<void>;
  start: (agentId: string) => void;
}) {
  const [address, setAddress] = useState("");
  const [task, setTask] = useState("");
  // The checked address while Lux asks what to test; unset otherwise.
  const [asking, setAsking] = useState<string>();
  const [invalid, setInvalid] = useState(false);
  // Counts clicks on the example card, which only looks real. Each click
  // shows the note again; it hides itself after a few seconds.
  const [examplePokes, setExamplePokes] = useState(0);
  useEffect(() => {
    if (!examplePokes) return;
    const timer = setTimeout(() => setExamplePokes(0), 3000);
    return () => clearTimeout(timer);
  }, [examplePokes]);
  const plan = useTestPlan({
    request,
    refresh,
    start,
    onApproved: () => {
      setAddress("");
      setTask("");
    },
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const url = appAddress(address);
    if (!url) {
      setInvalid(true);
      document.getElementById("first-test-url")?.focus();
      return;
    }
    setAsking(url);
  }

  // Skipping sends only the address, so Lux explores the whole site.
  function prepare(instructions: string) {
    if (!asking) return;
    setAsking(undefined);
    void plan.prepare(`${asking} ${instructions.trim()}`.trim());
  }

  return (
    <div className="first-test" data-bug-feed-empty data-first-test>
      <section className="first-test-intro" aria-labelledby="first-test-title">
        <h2 id="first-test-title">
          Lux finds bugs on your app while you sleep
        </h2>
        <p>Enter the address of your app, and Lux will:</p>
        <ol>
          <li>Visit your site</li>
          <li>Poke around and find bugs</li>
          <li>Report if it finds anything</li>
          <li>(Optional) draft PRs to fix the bugs!</li>
        </ol>
      </section>
      <form className="first-test-form" onSubmit={submit} noValidate>
        <div className="first-test-field" data-invalid={invalid || undefined}>
          <GlobeIcon className="first-test-globe" />
          {/* design-system: native input: the address and its submit button share one field. */}
          <input
            id="first-test-url"
            type="url"
            inputMode="url"
            autoComplete="url"
            spellCheck={false}
            aria-label="App address"
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? "first-test-url-error" : undefined}
            placeholder="https://staging.example.com"
            value={address}
            onChange={(event) => {
              setAddress(event.target.value);
              setInvalid(false);
            }}
          />
          <Button
            id="start-testing"
            type="submit"
            className="primary-action"
            disabled={plan.working}
          >
            {plan.working ? "Preparing test…" : "Start testing"}
            {plan.working ? null : <ArrowRightIcon />}
          </Button>
        </div>
        {invalid ? (
          <p id="first-test-url-error" className="form-error" role="alert">
            Enter an address like https://staging.example.com.
          </p>
        ) : null}
        {plan.error && !plan.proposal ? (
          <p className="form-error" role="alert">
            {plan.error}
          </p>
        ) : null}
      </form>
      <section
        className="first-test-example"
        aria-labelledby="first-test-example-title"
      >
        <h3 id="first-test-example-title">
          What a fix looks like <span>· Example</span>
        </h3>
        <article
          className="first-test-card"
          onClick={() => setExamplePokes((count) => count + 1)}
        >
          <div className="first-test-shot" aria-hidden="true">
            <div className="first-test-shot-bar">
              <i />
              <i />
              <i />
              <b />
            </div>
            <div className="first-test-shot-body">
              <div className="first-test-shot-query" />
              <div className="first-test-shot-change" />
              <i style={{ width: "78%" }} />
              <i style={{ width: "56%" }} />
              <i style={{ width: "64%" }} />
            </div>
            <span className="first-test-shot-play" />
          </div>
          <div className="first-test-card-copy">
            <p className="first-test-meta">
              <span className="first-test-severity">Medium</span>
              <span>docs.example.com/search</span>
            </p>
            <h4>Search can’t find the rate limits page</h4>
            <p>
              Reference pages are missing from the search index, so readers get
              no results.
            </p>
            <p className="first-test-pr">
              <PullRequestIcon />
              <span>Draft fix ready · 1 file changed</span>
            </p>
          </div>
          <p className="first-test-example-note" role="status">
            {examplePokes ? (
              <span key={examplePokes}>
                Just an example. Start a test to see real fixes.
              </span>
            ) : null}
          </p>
        </article>
      </section>
      {asking ? (
        <Dialog.Root
          open
          onOpenChange={(next) => {
            if (!next) setAsking(undefined);
          }}
        >
          <DialogFrame
            id="first-test-ask"
            title="What should Lux test?"
            onClose={() => setAsking(undefined)}
            wide
            footer={
              <>
                <Button variant="secondary" onClick={() => prepare("")}>
                  Skip
                </Button>
                <Button
                  className="primary-action"
                  disabled={!task.trim()}
                  onClick={() => prepare(task)}
                >
                  Continue
                </Button>
              </>
            }
          >
            <div className="quickstart-plan">
              <InputArea
                id="first-test-task"
                autoFocus
                aria-label="Instructions"
                placeholder="Check that a returning customer can check out with a saved address."
                rows={3}
                maxLength={11_000}
                value={task}
                onValueChange={setTask}
              />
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
                      aria-pressed={task === example}
                      onClick={() => setTask(example)}
                    >
                      {example}
                    </Button>
                  ))}
                </div>
              </div>
              <p>Skip to let Lux explore the whole site.</p>
            </div>
          </DialogFrame>
        </Dialog.Root>
      ) : null}
      {plan.review}
    </div>
  );
}
