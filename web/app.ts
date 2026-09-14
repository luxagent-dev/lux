import type {
  Agent,
  Project,
  Run,
  Finding,
  Evidence,
  Activity,
  Coverage,
  Resource,
  AgentInput,
  ProjectInput,
  UsageLedger,
} from "../src/domain.ts";

const weekDays = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

type RunSummary = Omit<Run, "snapshot" | "prompts" | "fixCheck"> & {
  projectId: string;
  agentName: string;
};
interface State {
  localTargets?: boolean;
  usage?: UsageLedger;
  hosted?: boolean;
  ready?: boolean;
  csrf: string;
  model: string;
  keyPresent: boolean;
  projects: Project[];
  agents: Agent[];
  runs: RunSummary[];
  findings: Finding[];
  savedCredentials?: Record<string, string[]>;
}
interface Detail {
  sessionsStarted?: number;
  worker?: {
    state: string;
    error?: string | null;
    expires_at: string;
    heartbeat_at?: string | null;
  } | null;
  run: Run;
  events: Activity[];
  evidence: Evidence[];
  findings: Finding[];
  coverage: Coverage[];
  resources: Resource[];
}
interface Preflight {
  ready: boolean;
  checks: {
    label: string;
    status: "pass" | "warning" | "fail";
    detail: string;
  }[];
  reservation: { minutes: number; actions: number; remainingAfterRun?: number };
}
interface Account {
  limits: { concurrent_runs: number; monthly_minutes: number };
  reservedMinutes: number;
}
interface CustomerTest {
  id: string;
  name: string;
  expires_at: string;
  cleanup_requested_at: string | null;
  cleanup_completed_at: string | null;
}
const $ = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const esc = (value: unknown) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );
const badge = (state: string) =>
  `<span class="badge ${esc(state)}">${esc(state.charAt(0).toUpperCase() + state.slice(1))}</span>`;
const date = (value: string) =>
  new Date(value).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
let state: State;
let tab = "overview";
let runPage = 0;
let editing:
  | {
      type: "setup" | "agent" | "project" | "credential";
      id?: string;
      copy?: boolean;
    }
  | undefined;
let detail: Detail | undefined;
let pendingAgentId = "";
let loading = false;
let renderedData = "";
let renderRequested = false;
function notice(message: string) {
  $("notice").textContent = message;
  $("notice").hidden = !message;
}
async function request<T>(
  path: string,
  method = "GET",
  data?: unknown,
): Promise<T> {
  const response = await fetch(path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(state ? { "X-Lux-Csrf": state.csrf } : {}),
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const result = (await response.json()) as T & { error?: string };
  if (!response.ok) throw new Error(result.error || "Request failed.");
  return result;
}
const currentRoute = () => location.hash.slice(1).split("/");
async function refresh(force = false) {
  renderRequested ||= force;
  if (loading) return;
  loading = true;
  try {
    state = await request<State>("/api/state");
    renderUsage();
    for (const id of [
      "new-project",
      "new-agent",
      "credentials",
      "workspace-settings",
    ])
      $<HTMLButtonElement>(id).disabled = false;
    $("credentials").hidden = !state.hosted;
    $("api-tokens").hidden = !state.hosted;
    $("openai-settings").hidden = !state.hosted;
    $<HTMLButtonElement>("openai-settings").disabled = false;
    $<HTMLButtonElement>("api-tokens").disabled = false;
    $("connection").textContent =
      state.hosted && !state.ready
        ? "Service setup is incomplete"
        : state.keyPresent
          ? "API key configured"
          : state.hosted
            ? "Add your OpenAI key to start runs"
            : "API key missing";
    const filter = $<HTMLSelectElement>("project-filter"),
      selected = filter.value;
    filter.innerHTML =
      '<option value="">All projects</option>' +
      state.projects
        .map((p) => `<option value="${p.id}">${esc(p.name)}</option>`)
        .join("");
    filter.value = selected;
    const routeKey = location.hash;
    const [route, id] = currentRoute();
    if (route === "run" && id)
      detail = await request<Detail>(`/api/runs/${id}`);
    if (location.hash !== routeKey) {
      renderRequested = true;
      return;
    }
    // Preserve focus, open evidence, and selection while the operator inspects a run.
    if (
      renderRequested ||
      (!$<HTMLDialogElement>("editor").open &&
        !document.querySelector("#content input:focus") &&
        !document.querySelector("#content details[open]") &&
        JSON.stringify({ state, detail }) !== renderedData)
    )
      render();
  } catch (error) {
    notice(error instanceof Error ? error.message : "Cannot reach Lux.");
  } finally {
    loading = false;
  }
}
function renderUsage() {
  const ledger = $("usage-ledger");
  ledger.hidden = !state.usage;
  if (state.usage) {
    const usage = state.usage;
    ledger.innerHTML = `<h2>Cost and limits</h2><dl class="facts"><div><dt>Month</dt><dd>${esc(usage.month)}</dd></div><div><dt>Reserved minutes</dt><dd>${usage.reservedMinutes}</dd></div><div><dt>Remaining monthly minutes</dt><dd>${usage.remainingMinutes} / ${usage.monthlyMinutes}</dd></div><div><dt>Active workers</dt><dd>${usage.activeWorkers} / ${usage.concurrentRuns}</dd></div></dl><p>Each run reserves its time limit plus 10 minutes. Reservations remain after the run ends. Minutes are not a bill or a dollar estimate. Workers being started or removed count as active. Queued runs also use a run slot.</p>`;
  }
}
function render() {
  if (!state) return;
  renderedData = JSON.stringify({ state, detail });
  renderRequested = false;
  const [route = "agents", id] = currentRoute();
  const isFindings = route === "findings";
  const isRuns = route === "runs";
  $("runs-nav").classList.toggle("selected", isRuns || route === "run");
  $("agents-nav").classList.toggle(
    "selected",
    !isFindings && !isRuns && route !== "run",
  );
  $("findings-nav").classList.toggle("selected", isFindings);
  $("breadcrumb").textContent = isFindings
    ? "Findings"
    : isRuns
      ? "Runs"
      : route === "run"
        ? "Run"
        : "Agents";
  $("page-title").textContent = isFindings
    ? "Findings"
    : isRuns
      ? "Runs"
      : route === "run"
        ? detail?.run.snapshot.agent.name || "Run"
        : route === "agent"
          ? state.agents.find((a) => a.id === id)?.name || "Agent"
          : "Agents";
  $("page-description").textContent = isFindings
    ? "Confirmed failures and the evidence behind them."
    : isRuns
      ? "Every saved run, including runs from deleted agents."
      : route === "run"
        ? "Review progress, evidence, and cleanup."
        : "Give each agent a focused assignment.";
  $("new-agent").hidden = isRuns || route === "run" || route === "agent";
  document.querySelector<HTMLElement>(".toolbar")!.hidden = [
    "run",
    "agent",
  ].includes(route);
  $<HTMLInputElement>("search").placeholder = isFindings
    ? "Search findings"
    : isRuns
      ? "Search runs"
      : "Search agents";
  if (route === "run" && detail) return renderRun(detail);
  if (route === "agent" && id) return renderAgent(id);
  const query = $<HTMLInputElement>("search").value.toLowerCase(),
    projectId = $<HTMLSelectElement>("project-filter").value;
  if (isRuns) {
    const runs = state.runs.filter(
      (r) =>
        (!projectId || r.projectId === projectId) &&
        `${r.agentName} ${r.id} ${r.state} ${r.stopReason || ""}`
          .toLowerCase()
          .includes(query),
    );
    $("count").textContent =
      `${runs.length} ${runs.length === 1 ? "run" : "runs"}`;
    $("content").innerHTML = runs.length
      ? runList(runs)
      : '<div class="empty"><h2>No matching runs</h2><p>Start an agent to record its tests and results.</p></div>';
    return;
  }
  if (isFindings) {
    const findings = state.findings.filter(
      (f) =>
        f.status === "confirmed" &&
        (!projectId || f.projectId === projectId) &&
        `${f.title} ${f.surface}`.toLowerCase().includes(query),
    );
    $("count").textContent = `${findings.length} findings`;
    $("content").innerHTML = findings.length
      ? findings
          .map(
            (f) =>
              `<div class="run-row"><a href="#run/${f.runId}"><div class="name">${esc(f.title)}<div class="sub">${esc(f.surface)}</div></div><div>${badge(f.severity)}</div></a>${fixAction(f)}</div>`,
          )
          .join("")
      : '<div class="empty"><h2>No confirmed findings</h2><p>Findings appear after the recorded evidence passes verification.</p></div>';
    return;
  }
  const agents = state.agents.filter(
    (a) =>
      (!projectId || a.projectId === projectId) &&
      `${a.name} ${a.task}`.toLowerCase().includes(query),
  );
  $("count").textContent =
    `${agents.length} ${agents.length === 1 ? "agent" : "agents"}`;
  $("content").innerHTML = agents.length
    ? `<table class="table"><thead><tr><th>Agent</th><th>Scope</th><th>Latest run</th><th>Controls</th></tr></thead><tbody>${agents
        .map((agent) => {
          const run = state.runs.find((r) => r.agentId === agent.id),
            active =
              run && !["completed", "stopped", "failed"].includes(run.state);
          return `<tr><td><a class="row-link" href="#agent/${agent.id}"><div class="name">${esc(agent.name)}</div><div class="sub">${esc(state.projects.find((p) => p.id === agent.projectId)?.name)} · ${esc(agent.role)}</div>${agent.scheduleDisabledReason ? `<div class="sub">Schedule disabled: ${esc(agent.scheduleDisabledReason)}</div>` : ""}</a></td><td><div class="scope">${agent.rules
            .filter((r) => r.purpose === "test")
            .map((r) => esc(`${r.methods.join(", ")} ${r.path}`))
            .join(
              "<br>",
            )}</div></td><td>${run ? badge(run.state) : '<span class="muted">Not started</span>'}${run ? `<div class="sub">${date(run.createdAt)}</div>` : ""}</td><td><div class="actions">${active ? `<button data-view="${run.id}">Open run</button>` : `<button data-start="${agent.id}">Run now</button>`}<button data-edit="${agent.id}" class="quiet" aria-label="Edit ${esc(agent.name)}">Edit</button></div></td></tr>`;
        })
        .join("")}</tbody></table>`
    : `<div class="empty"><h2>${state.agents.length ? "No matching agents" : "Create your first test agent"}</h2><p>Choose one screen, endpoint, or workflow. Set its scope and decide when it should stop.</p><button class="primary" data-create="${state.projects.length ? "agent" : "setup"}">${state.projects.length ? "Create agent" : "Create test"}</button></div>`;
}
function renderAgent(id: string) {
  const agent = state.agents.find((a) => a.id === id);
  if (!agent) return;
  const runs = state.runs.filter((r) => r.agentId === id);
  $("content").innerHTML =
    `<a class="back" href="#agents">← All agents</a><div class="detail-head"><p>${esc(agent.task)}</p>${agent.scheduleDisabledReason ? `<p>Schedule disabled: ${esc(agent.scheduleDisabledReason)}</p>` : ""}<div class="actions"><button data-edit="${id}">Edit assignment</button><button data-copy="${id}">Copy agent</button><button data-delete-agent="${id}" class="quiet">Delete agent</button><button class="primary" data-start="${id}">Run now</button></div></div><div class="detail-grid"><div class="panel"><h3>Runs</h3>${runs.length ? runList(runs) : "<p>No runs yet.</p>"}</div><div class="panel"><h3>Assignment</h3><dl class="facts"><dt>Role</dt><dd>${esc(agent.role)}</dd><dt>Stop rule</dt><dd>${agent.mode === "first" ? "First confirmed bug" : "Complete scoped coverage"}</dd><dt>Limits</dt><dd>${agent.maxMinutes} minutes · ${agent.maxActions} requests</dd><dt>Schedule</dt><dd>${agent.intervalMinutes ? `At least ${agent.intervalMinutes} minutes apart · ${esc((agent.scheduleWindow?.days ?? [0, 1, 2, 3, 4, 5, 6]).map((day) => weekDays[day]).join(", "))} · ${esc(agent.scheduleWindow?.start ?? "00:00")}–${esc(agent.scheduleWindow?.end ?? "24:00")} UTC · Maximum ${agent.scheduleWindow?.maxRunsPerMonth ?? 30} scheduled runs per month` : "Manual"}</dd><dt>Model</dt><dd>${esc(state.model)}</dd></dl><h3>Scope</h3>${agent.rules.map((r) => `<p><span class="scope">${esc(r.methods.join(", "))} ${esc(r.path)}</span><br>${esc(r.purpose)} · ${esc(r.effect)}</p>`).join("")}</div></div>`;
}
function runRow(run: RunSummary, count: number): string {
  return `<a class="run-row" href="#run/${run.id}"><div><div class="name">${esc(run.agentName)}</div><div class="sub">${date(run.createdAt)} · ${run.actions} actions · confirmed findings: ${count}</div><div class="sub">${esc(run.stopReason || "")}</div></div>${badge(run.state)}</a>`;
}
function runList(runs: RunSummary[]): string {
  runPage = Math.min(runPage, Math.max(0, Math.ceil(runs.length / 50) - 1));
  const counts = new Map<string, number>();
  for (const finding of state.findings)
    if (finding.status === "confirmed")
      counts.set(finding.runId, (counts.get(finding.runId) ?? 0) + 1);
  return (
    runs
      .slice(runPage * 50, (runPage + 1) * 50)
      .map((run) => runRow(run, counts.get(run.id) ?? 0))
      .join("") +
    `<div class="actions"><button data-run-page="${runPage - 1}" ${runPage === 0 ? "disabled" : ""}>Previous</button><span>Page ${runPage + 1} of ${Math.max(1, Math.ceil(runs.length / 50))}</span><button data-run-page="${runPage + 1}" ${(runPage + 1) * 50 >= runs.length ? "disabled" : ""}>Next</button></div>`
  );
}
function attachmentEditor(f: Finding, evidence: Evidence[]): string {
  const options = evidence.flatMap((e) => [
    ...(e.observation.hasScreenshot || e.observation.screenshot
      ? [{ e, kind: "screenshot" }]
      : []),
    ...(["http", "browser_network"].includes(e.kind)
      ? [{ e, kind: "network" }]
      : []),
  ]);
  return `<details class="report-attachments"><summary>Report attachments</summary><p>Select up to 10 records. Network attachments contain only the method, URL path, status, and time. Review screenshots for private content before selection.</p><div class="attachment-options">${options.map(({ e, kind }) => `<label class="check-label"><input type="checkbox" data-attachment="${kind}" value="${e.id}" ${f.reportAttachments?.some((a) => a.evidenceId === e.id && a.kind === kind) ? "checked" : ""}>${kind === "screenshot" ? "Screenshot" : "Network record"} · ${esc(e.action.method || "")} ${esc(e.observation.url || "")} · ${date(e.createdAt)}</label>${kind === "screenshot" ? `<a href="/api/evidence/${e.id}/screenshot" target="_blank" rel="noopener">View private screenshot</a>` : ""}`).join("") || "<p>No screenshots or network records saved.</p>"}</div><button data-save-attachments="${f.id}">Save attachments</button><span role="status" class="attachment-status"></span></details><a href="/api/findings/${f.id}/report">Download finding report</a>`;
}
function findingHtml(f: Finding, evidence: Evidence[]): string {
  return `<details class="finding"><summary>${badge(f.status)}<strong>${esc(f.title)}</strong>${badge(f.severity)}</summary><div class="finding-actions"><button type="button" data-copy-finding="${f.id}">Copy bug report</button></div><dl class="facts"><dt>Surface</dt><dd class="scope">${esc(f.surface)}</dd><dt>Expected</dt><dd>${esc(f.expected)}</dd><dt>Basis</dt><dd>${esc(f.basis)}</dd><dt>Actual</dt><dd>${esc(f.actual)}</dd><dt>Reproduce</dt><dd>${esc(f.steps)}</dd><dt>Verification</dt><dd>${esc(f.verification || "Pending")}</dd></dl>${fixAction(f)}${attachmentEditor(f, evidence)}${evidence
    .filter((e) => f.evidenceIds.includes(e.id))
    .map(evidenceHtml)
    .join("")}</details>`;
}
function fixAction(f: Finding): string {
  if (f.status !== "confirmed") return "";
  const latest = state.runs.find((r) => r.id === f.fixRunId);
  const active =
    latest && !["completed", "stopped", "failed"].includes(latest.state);
  return `<div class="actions">${badge((f.resolution || "open").replaceAll("_", " "))}<button data-verify-fix="${f.id}" ${active ? "disabled" : ""}>Verify fix</button>${f.fixRunId ? `<a class="back" href="#run/${f.fixRunId}">Latest fix check</a>` : ""}</div>`;
}
function evidenceHtml(e: Evidence) {
  return `<details class="evidence" data-evidence="${e.id}"><summary><span class="scope">${esc(e.action.method || `${e.kind}${e.action.action ? ` ${e.action.action}` : ""}`)} ${esc(e.observation.url || "Recorded action")}</span><span class="sub">${e.observation.status === undefined ? "Response recorded" : `HTTP ${esc(e.observation.status)}`} · ${esc(e.phase)} · ${date(e.createdAt)}</span></summary><div class="trace-detail">Loading saved inputs and result…</div></details>`;
}
function renderRun(data: Detail) {
  const { run, events, findings, coverage, resources, evidence } = data;
  const terminal = ["completed", "stopped", "failed"].includes(run.state),
    canPause = ["queued", "running", "verifying"].includes(run.state),
    canResume =
      ["paused", "blocked"].includes(run.state) &&
      (!data.worker || data.worker.state === "active");
  let pane = "";
  if (tab === "overview") {
    const confirmed = findings.filter((f) => f.status === "confirmed");
    const pending = findings.filter((f) =>
      ["candidate", "unresolved"].includes(f.status),
    );
    const tested = coverage.filter((item) =>
      ["passed", "bug"].includes(item.status),
    ).length;
    const blocked = coverage.filter((item) => item.status === "blocked").length;
    const resourceCleanup = resources.filter(
      (resource) => resource.state !== "complete",
    );
    const lifecycleCleanup =
      !terminal || Boolean(data.worker && data.worker.state !== "retired");
    const cleanupCount = resourceCleanup.length + (lifecycleCleanup ? 1 : 0);
    pane = `<div class="result-summary"><section><h3>What failed?</h3><strong>${confirmed.length}</strong><p>${confirmed.length === 1 ? "confirmed finding" : "confirmed findings"}${pending.length ? ` · ${pending.length} need review` : ""}</p></section><section><h3>What was tested?</h3><strong>${tested} / ${coverage.length}</strong><p>${blocked ? `${blocked} blocked · ` : ""}${coverage.length - tested - blocked} planned</p></section><section><h3>What needs cleanup?</h3><strong>${cleanupCount}</strong><p>${cleanupCount ? "items still need attention" : "cleanup needs no action"}</p></section></div><p class="run-conclusion">${esc(run.stopReason || (terminal ? "No stop reason recorded." : "This run is not complete."))}</p>${confirmed.map((f) => findingHtml(f, evidence)).join("") || "<p>No confirmed defect was recorded. This does not prove that the software has no defects.</p>"}<details class="result-details"><summary>Coverage details</summary>${coverage.length ? coverage.map((c) => `<div class="run-row"><div>${esc(c.description)}<div class="sub">${esc(c.key)} · ${c.evidenceIds.length} evidence records</div></div>${badge(c.status)}</div>`).join("") : "<p>No coverage records were saved.</p>"}<p class="muted">Planned means not completed. An action or an HTTP success status alone is not a passed test.</p></details><details class="result-details"><summary>Cleanup details</summary>${data.worker ? `<p>Worker allocation: ${esc(data.worker.state)}. ${esc(data.worker.error || "")}</p>` : ""}${resources.length ? resources.map((r) => `<div class="finding"><h3>${esc(r.label)} ${badge(r.state)}</h3><p class="scope">${esc(r.method)} ${esc(r.url)}</p><p>${esc(r.error || "Absence will be checked after deletion.")}</p></div>`).join("") : "<p>No disposable resources were registered.</p>"}</details><details class="result-details"><summary>Run configuration</summary><h3>Task</h3><p class="prompt-text">${esc(run.snapshot.agent.task)}</p><h3>Expected behavior</h3><p class="prompt-text">${esc(run.snapshot.project.notes || "No project notes were saved.")}</p><details class="finding"><summary>System prompts</summary><p>Saved configuration for this run. Action evidence shows what executed.</p>${run.prompts ? `<h3>Explorer</h3><p class="prompt-text">${esc(run.prompts.explore)}</p><h3>Verifier</h3><p class="prompt-text">${esc(run.prompts.verify)}</p>` : "<p>System prompts were not saved for this older run.</p>"}</details></details>`;
  }
  if (tab === "activity")
    pane = `<div class="feed">${
      events.length
        ? [...events]
            .reverse()
            .map(
              (e) =>
                `<div class="event"><time>${new Date(e.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time><span>${esc(e.message)}</span></div>`,
            )
            .join("")
        : "<p>No activity yet.</p>"
    }</div>`;
  if (tab === "overview" && run.fixCheck)
    pane = `<h3>Fix verification</h3><p>${run.state === "completed" ? esc((run.fixResult?.status || "open").replaceAll("_", " ")) : "Open — the check has not completed."}</p><p>Only the saved procedure is replayed. No model exploration is used.</p><p>${run.fixIndex || 0} / ${run.fixCheck.steps.length} saved actions completed.</p><h3>Saved assertion</h3><pre>${esc(JSON.stringify(run.fixCheck.assertion, null, 2))}</pre><a class="back" href="#run/${run.fixCheck.sourceRunId}">Original finding and procedure</a>${
      run.fixResult
        ? evidence
            .filter((e) => e.id === run.fixResult!.evidenceId)
            .map(evidenceHtml)
            .join("")
        : ""
    }`;
  if (tab === "evidence")
    pane = evidence.length
      ? evidence.map(evidenceHtml).join("")
      : "<p>No evidence yet.</p>";
  $("content").innerHTML =
    `<a class="back" href="#runs">← All runs</a><div class="detail-head"><div>${badge(run.state)}<p>${run.actions} actions · ${run.snapshot.agent.rules.length} scope rules</p></div><div class="actions">${canPause ? `<button data-control="pause" data-run="${run.id}">Pause</button>` : ""}${canResume ? `<button data-control="resume" data-run="${run.id}">Resume</button>` : ""}${!terminal ? `<button data-control="stop" data-run="${run.id}">Stop and clean up</button>` : ""}<a class="button-link" href="/api/runs/${run.id}/export">Export</a></div></div>${run.error ? `<div class="status-note">${esc(run.error)}</div>` : ""}<div class="detail-grid"><div><div class="tabs">${["overview", "activity", "evidence"].map((t) => `<button data-tab="${t}" aria-pressed="${tab === t}" class="${tab === t ? "selected" : ""}">${t.charAt(0).toUpperCase() + t.slice(1)}</button>`).join("")}</div>${pane}${["running", "verifying"].includes(run.state) ? `<form id="message-form" class="message-form"><input id="message" aria-label="Instructions for agent" placeholder="Guide the agent within its current scope" required maxlength="10000"><button type="submit">Send</button></form>` : ""}</div><div class="panel"><h3>Run details</h3><dl class="facts"><dt>Model</dt><dd>${esc(run.model || "Not saved for this older run")}</dd><dt>Started</dt><dd>${date(run.createdAt)}</dd><dt>Role</dt><dd>${esc(run.snapshot.agent.role)}</dd><dt>Actions used</dt><dd>${run.actions} / ${run.snapshot.agent.maxActions}</dd>${data.sessionsStarted !== undefined ? `<dt>Model sessions started</dt><dd>${data.sessionsStarted}${run.sessionCreating ? " (another session awaits confirmation)" : ""}</dd>` : ""}${data.worker ? `<dt>Reserved minutes</dt><dd>${run.snapshot.agent.maxMinutes + 10}</dd><dt>Worker</dt><dd>${esc(data.worker.state)}</dd><dt>Worker expiry</dt><dd>${esc(date(data.worker.expires_at))}</dd>` : ""}<dt>Time limit</dt><dd>${run.snapshot.agent.maxMinutes} minutes</dd><dt>Phase</dt><dd>${run.phase === "verify" ? "Verification" : "Exploration"}</dd><dt>Clean passes</dt><dd>${run.cleanPasses}</dd><dt>Stop reason</dt><dd>${esc(run.stopReason || "—")}</dd></dl><h3>Test scope</h3>${run.snapshot.agent.rules.map((r) => `<p><span class="scope">${esc(r.methods.join(", "))} ${esc(r.path)}</span><br>${esc(r.purpose)}</p>`).join("")}</div></div>`;
  if (run.fixCheck) document.getElementById("message-form")?.remove();
  if (data.worker?.state === "retired" && run.state === "blocked") {
    document
      .querySelector(".detail-head .actions")
      ?.insertAdjacentHTML(
        "beforeend",
        `<button data-control="close" data-run="${run.id}">Close after manual review</button>`,
      );
  }
  $("message-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void act(async () => {
      await request(`/api/runs/${run.id}/control`, "POST", {
        command: "message",
        message: $<HTMLInputElement>("message").value,
      });
      $<HTMLInputElement>("message").value = "";
      notice("Instruction sent.");
    });
  });
}
function field(
  name: string,
  label: string,
  value = "",
  type = "text",
  extra = "",
) {
  return `<label for="f-${name}">${label}</label><input id="f-${name}" name="${name}" type="${type}" value="${esc(value)}" ${extra}>`;
}
const methods = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
function scopeRows(rules?: Agent["rules"]) {
  const rows = (
    rules ?? [
      { methods: ["GET"], path: "/", purpose: "test", effect: "resource" },
    ]
  ).flatMap((rule) => rule.methods.map((method) => ({ ...rule, method })));
  return rows
    .map(
      (rule) =>
        `<div class="scope-row"><select name="ruleMethod" aria-label="Request method">${methods.map((method) => `<option ${method === rule.method ? "selected" : ""}>${method}</option>`).join("")}</select><input name="rulePath" aria-label="Request path" required value="${esc(rule.path)}" placeholder="/login"><select name="rulePurpose" aria-label="Scope purpose"><option value="test" ${rule.purpose === "test" ? "selected" : ""}>Test</option><option value="support" ${rule.purpose === "support" ? "selected" : ""}>Support</option></select><select name="ruleEffect" aria-label="Write effect"><option value="resource" ${rule.effect === "resource" ? "selected" : ""}>Resource</option><option value="session" ${rule.effect === "session" ? "selected" : ""}>Session</option></select><button type="button" class="quiet" data-remove-rule aria-label="Remove scope rule">Remove</button></div>`,
    )
    .join("");
}
function scopeEditor(rules?: Agent["rules"]) {
  return `<div id="scope-label" class="field-label">Scope <span class="required-mark" aria-hidden="true">*</span></div><div id="scope-fields" role="group" aria-labelledby="scope-label" aria-describedby="scope-error"><div class="scope-head" aria-hidden="true"><span>Method</span><span>Path</span><span>Purpose</span><span>Effect</span><span></span></div><div id="scope-rules">${scopeRows(rules)}</div><button type="button" id="add-rule">Add scope rule</button><p id="scope-error" class="hint" role="alert" hidden></p></div><p class="hint">Test marks the surface under review. Support permits setup. Use session only for login or logout writes. Other writes require registered cleanup.</p>`;
}
function scopeError(message = "") {
  const scope = document.getElementById("scope-fields");
  if (!scope) return;
  scope.setAttribute("aria-invalid", String(!!message));
  $("scope-error").textContent = message;
  $("scope-error").hidden = !message;
  if (!message && $("form-error").textContent === "Complete the Scope section.")
    $("form-error").textContent = "";
}
function readRules() {
  return [...document.querySelectorAll<HTMLElement>(".scope-row")].map(
    (row) => ({
      methods: [
        row.querySelector<HTMLSelectElement>('[name="ruleMethod"]')!.value,
      ],
      path: row.querySelector<HTMLInputElement>('[name="rulePath"]')!.value,
      purpose: row.querySelector<HTMLSelectElement>('[name="rulePurpose"]')!
        .value,
      effect: row.querySelector<HTMLSelectElement>('[name="ruleEffect"]')!
        .value,
    }),
  );
}
function scheduleEditor(agent?: Agent, copy = false) {
  const enabled = !copy && Boolean(agent?.intervalMinutes);
  return `<label class="check-label"><input type="checkbox" name="scheduled" aria-label="Run on a schedule" ${enabled ? "checked" : ""}>Run on a schedule <small aria-hidden="true">Optional</small></label><p class="hint">Optional. You can run this agent now without a schedule.</p><fieldset id="schedule-fields" ${enabled ? "" : "hidden disabled"}><legend>Schedule</legend>${field("intervalMinutes", "Minimum interval (minutes)", String(agent?.intervalMinutes || 60), "number", 'min="1" max="10080" required')}<fieldset><legend>Schedule days (UTC)</legend>${weekDays.map((day, index) => `<label class="check-label"><input type="checkbox" name="scheduleDays" value="${index}" ${(agent?.scheduleWindow.days ?? [0, 1, 2, 3, 4, 5, 6]).includes(index) ? "checked" : ""}> ${day}</label>`).join("")}</fieldset><div class="field-row"><div>${field("scheduleStart", "Start time (UTC)", agent?.scheduleWindow.start ?? "00:00", "time", "required")}</div><div>${field("scheduleEnd", "End time (UTC)", agent?.scheduleWindow.end === "24:00" ? "00:00" : (agent?.scheduleWindow.end ?? "00:00"), "time", "required")}</div></div>${field("maxRunsPerMonth", "Maximum scheduled runs per month", String(agent?.scheduleWindow.maxRunsPerMonth ?? 30), "number", 'min="1" max="1000" required')}<p class="hint">An end time of 00:00 means midnight at the end of the day. Overnight windows use the selected start day. Failed and stopped runs count toward the monthly limit. Manual starts do not use this count. A scheduled run waits if this agent has unfinished work.</p></fieldset>`;
}
function readScheduleWindow(data: FormData) {
  if (!data.has("scheduled"))
    return state.agents.find((agent) => agent.id === editing?.id)
      ?.scheduleWindow;
  return {
    days: data.getAll("scheduleDays").map(Number),
    start: String(data.get("scheduleStart")),
    end:
      data.get("scheduleEnd") === "00:00"
        ? "24:00"
        : String(data.get("scheduleEnd")),
    maxRunsPerMonth: Number(data.get("maxRunsPerMonth")),
  };
}
function projectOptions(setup = false) {
  const name = setup ? "projectName" : "name";
  const notes = setup ? "projectNotes" : "notes";
  return `<details class="section-label"><summary>Project options <small>Optional</small></summary>${field(name, "Project name <small>Optional</small>", "", "text", 'maxlength="200" placeholder="Defaults to the application URL"')}<label for="f-${notes}">Expected behavior <small>Optional</small></label><textarea id="f-${notes}" name="${notes}" rows="3" placeholder="Invalid login credentials must return 401."></textarea><p class="hint">Use this when the agent needs a specific result to test.</p>${field("credentialEnv", "API credential variable <small>Optional</small>", "", "text", 'placeholder="LUX_TARGET_API_TOKEN"')}<label class="check-label"><input name="allowLocal" type="checkbox">Allow this target on a local or private network <small>Optional</small></label>${setup ? "" : '<label for="f-mcps">MCP connections <small>Optional</small></label><p class="hint">JSON array. Set name, url, tools, and readOnlyTools. Only explicitly permitted read tools can run.</p><textarea id="f-mcps" name="mcps" rows="4" placeholder=\'[{"name":"logs","url":"https://example.com/mcp","tools":["search"],"readOnlyTools":["search"]}]\'></textarea>'}</details>`;
}
function agentOptions(
  agent?: Agent,
  copy = false,
  includeMcp = true,
  guidedSetup = false,
) {
  return `<details class="section-label"><summary>Agent options <small>Optional</small></summary>${field("role", "User role <small>Optional</small>", agent?.role || "Customer", "text", "required")}<label for="f-mode">Stop rule <small>Optional</small></label><select id="f-mode" name="mode"><option value="first">First confirmed bug</option><option value="coverage" ${agent?.mode === "coverage" ? "selected" : ""}>Complete scoped coverage</option></select><div class="field-row"><div>${field("maxFindings", "Maximum findings <small>Optional</small>", String(agent?.maxFindings || (guidedSetup ? 3 : 5)), "number", 'min="1" max="50" required')}</div><div>${field("maxMinutes", "Time limit (minutes) <small>Optional</small>", String(agent?.maxMinutes || (guidedSetup ? 10 : 20)), "number", 'min="1" max="240" required')}</div></div><div class="field-row"><div>${field("maxActions", "Request limit <small>Optional</small>", String(agent?.maxActions || (guidedSetup ? 40 : 100)), "number", 'min="5" max="1000" required')}</div></div>${scheduleEditor(agent, copy)}${includeMcp ? '<label for="f-mcpTools">MCP tool scope <small>Optional</small></label><textarea id="f-mcpTools" name="mcpTools" rows="2" placeholder="logs/search">' + esc(agent?.mcpTools.join("\n") || "") + '</textarea><p class="hint">One connection/tool per line. Select only tools configured for the project.</p>' : ""}</details>`;
}
function openEditor(
  type: "setup" | "agent" | "project" | "credential",
  id?: string,
  copy = false,
) {
  if (!state) {
    notice("Wait for workspace settings to load.");
    return;
  }
  if (copy && !state.agents.some((agent) => agent.id === id)) {
    notice("This agent is no longer available. Reload the page.");
    return;
  }
  $("save-run-editor").hidden = !(
    type === "setup" ||
    (type === "agent" && (!id || copy))
  );
  $("save-editor").classList.toggle("primary", $("save-run-editor").hidden);
  $("editor-form").classList.remove("validation-attempted");
  if (type === "credential") {
    if (!state.projects.length) {
      notice("Add a project first.");
      return;
    }
    editing = { type };
    $("editor-title").textContent = "Save target credential";
    $("save-editor").textContent = "Save credential";
    $("form-error").textContent = "";
    $("editor-fields").innerHTML =
      `<label for="f-projectId">Project</label><select id="f-projectId" name="projectId" required>${state.projects.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join("")}</select>${field("name", "Configured credential variable", "", "text", 'required placeholder="LUX_TARGET_API_TOKEN"')}${field("value", "Credential value", "", "password", 'required autocomplete="off" maxlength="12000"')}<p class="hint">Use a credential variable configured on this project or its MCP connection. Values are encrypted and are never shown after saving.</p>`;
    $<HTMLDialogElement>("editor").showModal();
    return;
  }
  if (type === "agent" && !state.projects.length) {
    notice("Add the application as a project first.");
    return openEditor("setup");
  }
  editing = { type, id: copy ? undefined : id, copy };
  $("form-error").textContent = "";
  $("editor-title").textContent =
    type === "setup"
      ? "Create your first test"
      : type === "project"
        ? "Add project"
        : copy
          ? "Copy agent"
          : id
            ? "Edit agent"
            : "Create agent";
  $("save-editor").textContent =
    type === "setup"
      ? "Create test"
      : type === "project"
        ? "Add project"
        : copy
          ? "Create copy"
          : id
            ? "Save assignment"
            : "Create agent";
  if (type === "setup")
    $("editor-fields").innerHTML =
      `<div class="setup-step"><span>1</span><div><h3>Target</h3><p>Enter the application URL.</p></div></div>${field("projectOrigin", "Application URL", "", "url", 'required placeholder="https://staging.example.com"')}<div class="setup-step"><span>2</span><div><h3>Assignment</h3><p>Give the agent one clear job and an explicit boundary.</p></div></div>${field("agentName", "Agent name", "", "text", 'required maxlength="200" placeholder="Login validation"')}<label for="f-task">Assignment</label><textarea id="f-task" name="task" rows="3" required placeholder="Test invalid login behavior and session persistence."></textarea>${scopeEditor()}${projectOptions(true)}${agentOptions(undefined, false, false, true)}`;
  else if (type === "project")
    $("editor-fields").innerHTML =
      `${field("origin", "Application URL", "", "url", 'required placeholder="https://staging.example.com"')}${projectOptions()}`;
  else {
    const a = state.agents.find((a) => a.id === id);
    $("editor-fields").innerHTML =
      `<label for="f-projectId">Project</label><select id="f-projectId" name="projectId" required>${copy ? '<option value="">Select destination project</option>' : ""}${state.projects.map((p) => `<option value="${p.id}" ${!copy && a?.projectId === p.id ? "selected" : ""}>${esc(p.name)} · ${esc(p.origin)}</option>`).join("")}</select>${field("name", "Agent name", copy ? `${a!.name.slice(0, 193)} (copy)` : a?.name || "", "text", 'required placeholder="Login behavior" maxlength="200"')}<label for="f-task">Assignment</label><textarea id="f-task" name="task" rows="3" required placeholder="Test login validation and persistence. Invalid credentials must return 401.">${esc(a?.task || "")}</textarea>${scopeEditor(a?.rules)}${agentOptions(a, copy)}`;
  }
  if (type === "agent") {
    if (copy)
      $("editor-fields").insertAdjacentHTML(
        "afterbegin",
        '<p class="hint">Select the project for the target environment. To add an environment, cancel and add a project with its URL first. Review the assignment and scope for that target. The copy uses its project credentials and MCP connections. Runs and history are not copied. The schedule is off to prevent automatic runs.</p>',
      );
  }
  if (type === "agent" || type === "setup") {
    const mode = $<HTMLSelectElement>("f-mode");
    const maxFindings = $<HTMLInputElement>("f-maxFindings");
    const updateFindingLimit = () => {
      maxFindings.disabled = mode.value === "first";
      maxFindings.parentElement!.hidden = maxFindings.disabled;
    };
    mode.addEventListener("change", updateFindingLimit);
    updateFindingLimit();
  }
  $<HTMLDialogElement>("editor").showModal();
  if (
    ["project", "setup"].includes(type) &&
    state.hosted &&
    !state.localTargets
  ) {
    const local = document.querySelector<HTMLInputElement>(
      'input[name="allowLocal"]',
    );
    if (local) {
      local.disabled = true;
      local.closest("label")!.hidden = true;
    }
  }
}
async function act(fn: () => Promise<void>) {
  try {
    notice("");
    await fn();
    await refresh();
  } catch (error) {
    notice(error instanceof Error ? error.message : "Action failed.");
  }
}
async function showPreflight(agentId: string) {
  if (state.hosted && !state.keyPresent) return act(openOpenAISettings);
  if (pendingAgentId) return;
  pendingAgentId = agentId;
  notice("Checking agent…");
  const dialog = $<HTMLDialogElement>("preflight-dialog");
  $("preflight-results").innerHTML = "<p>Checking the run boundary…</p>";
  $("preflight-error").textContent = "";
  $<HTMLButtonElement>("confirm-start").disabled = true;
  try {
    const result = await request<Preflight>(
      `/api/agents/${agentId}/preflight`,
      "POST",
      {},
    );
    if (pendingAgentId !== agentId) return;
    $("preflight-results").innerHTML =
      `<div class="preflight-list">${result.checks.map((check) => `<div class="preflight-check ${check.status}"><span aria-hidden="true">${check.status === "pass" ? "✓" : check.status === "warning" ? "!" : "×"}</span><div><strong>${esc(check.label)}</strong><p>${esc(check.detail)}</p></div></div>`).join("")}</div><div class="reservation"><strong>Run reservation</strong><p>${result.reservation.minutes} minutes · ${result.reservation.actions} requests${result.reservation.remainingAfterRun === undefined ? "" : ` · ${result.reservation.remainingAfterRun} monthly minutes remain after reservation`}</p></div>`;
    if (
      result.ready &&
      result.checks.every((check) => check.status === "pass")
    ) {
      await startAgent(agentId);
      return;
    }
    $<HTMLButtonElement>("confirm-start").disabled = !result.ready;
    dialog.showModal();
  } catch (error) {
    $("preflight-error").textContent =
      error instanceof Error ? error.message : "The run check failed.";
    dialog.showModal();
  } finally {
    notice("");
  }
}
async function startAgent(agentId: string) {
  const run = await request<Run>(`/api/agents/${agentId}/runs`, "POST", {});
  $<HTMLDialogElement>("preflight-dialog").close();
  pendingAgentId = "";
  location.hash = `run/${run.id}`;
  await refresh();
}
async function loadWorkspace() {
  $("workspace-error").textContent = "";
  $("workspace-project-list").innerHTML =
    state.projects
      .map((project) => {
        const agents = state.agents.filter(
          (agent) => agent.projectId === project.id,
        );
        const configuredCredentials = [
          ...new Set(
            [
              project.credentialEnv,
              ...project.mcps.map((connection) => connection.credentialEnv),
            ].filter(Boolean),
          ),
        ];
        const credentials = configuredCredentials.filter((name) =>
          state.savedCredentials?.[project.id]?.includes(name),
        );
        return `<div class="workspace-project"><div><strong>${esc(project.name)}</strong><p>${esc(project.origin)} · ${agents.length} ${agents.length === 1 ? "agent" : "agents"}</p></div><div class="actions">${state.hosted ? credentials.map((name) => `<button type="button" class="quiet" data-remove-credential="${esc(name)}" data-project="${project.id}">Remove ${esc(name)}</button>`).join("") : ""}<button type="button" class="quiet danger" data-delete-project="${project.id}">Delete project</button></div></div>`;
      })
      .join("") || "<p>No projects.</p>";
  $("account-settings").hidden = !state.hosted;
  $("customer-tests").hidden = !state.hosted;
  if (state.hosted) {
    const [account, tests] = await Promise.all([
      request<Account>("/api/account"),
      request<CustomerTest[]>("/api/tests"),
    ]);
    $("account-usage").textContent =
      `${account.reservedMinutes} of ${account.limits.monthly_minutes} monthly minutes are reserved.`;
    $<HTMLInputElement>("account-concurrent").value = String(
      account.limits.concurrent_runs,
    );
    $<HTMLInputElement>("account-minutes").value = String(
      account.limits.monthly_minutes,
    );
    $("customer-test-list").innerHTML =
      tests
        .map(
          (test) =>
            `<div class="workspace-project"><div><strong>${esc(test.name)}</strong><p>${test.cleanup_completed_at ? "Cleanup complete" : test.cleanup_requested_at ? "Cleanup in progress" : `Expires ${esc(date(test.expires_at))}`}</p></div>${test.cleanup_completed_at ? "" : `<button type="button" data-cleanup-test="${test.id}">Request cleanup</button>`}</div>`,
        )
        .join("") || "<p>No customer test records.</p>";
  }
}
$("new-project").addEventListener("click", () => openEditor("project"));
$<HTMLButtonElement>("workspace-settings").addEventListener("click", () =>
  act(async () => {
    await loadWorkspace();
    $<HTMLDialogElement>("workspace-dialog").showModal();
  }),
);
$("close-workspace").addEventListener("click", () =>
  $<HTMLDialogElement>("workspace-dialog").close(),
);
$<HTMLFormElement>("workspace-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void act(async () => {
    const data = new FormData(event.currentTarget as HTMLFormElement);
    await request("/api/account", "PUT", {
      concurrentRuns: Number(data.get("concurrentRuns")),
      monthlyMinutes: Number(data.get("monthlyMinutes")),
    });
    await loadWorkspace();
    notice("Usage limits saved.");
  });
});
$("workspace-project-list").addEventListener("click", (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
    "button",
  );
  if (!button) return;
  if (button.dataset.deleteProject) {
    const project = state.projects.find(
      (item) => item.id === button.dataset.deleteProject,
    );
    if (
      !confirm(
        `Delete ${project?.name || "this project"}? Historical run evidence is retained.`,
      )
    )
      return;
    void act(async () => {
      await request(`/api/projects/${button.dataset.deleteProject}`, "DELETE");
      await refresh(true);
      await loadWorkspace();
    });
  }
  if (button.dataset.removeCredential) {
    if (!confirm(`Remove ${button.dataset.removeCredential}?`)) return;
    void act(async () => {
      await request(
        `/api/projects/${button.dataset.project}/credentials`,
        "DELETE",
        { name: button.dataset.removeCredential },
      );
      button.remove();
      notice("Credential removed.");
    });
  }
});
$("customer-test-list").addEventListener("click", (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
    "[data-cleanup-test]",
  );
  if (!button || !confirm("Stop this test and request verified cleanup?"))
    return;
  void act(async () => {
    await request(
      `/api/tests/${button.dataset.cleanupTest}/cleanup`,
      "POST",
      {},
    );
    await loadWorkspace();
  });
});
async function openOpenAISettings() {
  const status = await request<{
    configured: boolean;
    validated: boolean;
    updatedAt: string | null;
  }>("/api/account/openai-key");
  $("openai-status").textContent =
    status.configured && !status.validated
      ? "OpenAI rejected the saved key or its model access. Stop runs and complete cleanup before saving a valid key."
      : status.configured
        ? `Key configured. Last validated: ${status.updatedAt ? date(status.updatedAt) : "Unknown"}.`
        : "No key saved. Your own OpenAI key is required to start runs.";
  $("openai-error").textContent = "";
  $<HTMLInputElement>("openai-key").value = "";
  $<HTMLButtonElement>("remove-openai").disabled = !status.configured;
  $<HTMLDialogElement>("openai-editor").showModal();
}
$("openai-settings").addEventListener("click", () => act(openOpenAISettings));
const clearOpenAIInput = () => {
  $<HTMLInputElement>("openai-key").value = "";
};
$("close-openai").addEventListener("click", () => {
  clearOpenAIInput();
  $<HTMLDialogElement>("openai-editor").close();
});
$("openai-editor").addEventListener("cancel", clearOpenAIInput);
$("openai-editor").addEventListener("close", clearOpenAIInput);
async function changeOpenAIKey(remove: boolean) {
  for (const id of ["save-openai", "remove-openai"])
    $<HTMLButtonElement>(id).disabled = true;
  $("openai-error").textContent = "";
  try {
    await request(
      "/api/account/openai-key",
      remove ? "DELETE" : "PUT",
      remove ? undefined : { apiKey: $<HTMLInputElement>("openai-key").value },
    );
    $<HTMLDialogElement>("openai-editor").close();
    await refresh();
  } catch (error) {
    $("openai-error").textContent =
      error instanceof Error ? error.message : "Could not save key settings.";
  } finally {
    clearOpenAIInput();
    for (const id of ["save-openai", "remove-openai"])
      $<HTMLButtonElement>(id).disabled = false;
  }
}
$("openai-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void changeOpenAIKey(false);
});
$("remove-openai").addEventListener("click", () => void changeOpenAIKey(true));
async function loadTokens() {
  const tokens = await request<
    {
      id: string;
      name: string;
      scopes: string[];
      expires_at: string;
      revoked_at: string | null;
    }[]
  >("/api/tokens");
  $("token-list").innerHTML =
    tokens
      .map(
        (t) =>
          `<p>${esc(t.name)} · ${esc(t.scopes.join(", "))} · ${t.revoked_at ? "Revoked" : `Expires ${esc(date(t.expires_at))}`} ${!t.revoked_at ? `<button type="button" data-revoke-token="${esc(t.id)}">Revoke</button>` : ""}</p>`,
      )
      .join("") || "<p>No tokens.</p>";
}
$("api-tokens").addEventListener("click", () =>
  act(async () => {
    await loadTokens();
    $("token-error").textContent = "";
    $<HTMLDialogElement>("token-editor").showModal();
  }),
);
let tokenDialogVersion = 0;
function clearNewToken() {
  tokenDialogVersion++;
  $<HTMLInputElement>("new-token").value = "";
}
$("close-tokens").addEventListener("click", () => {
  clearNewToken();
  $<HTMLDialogElement>("token-editor").close();
});
$("token-editor").addEventListener("cancel", clearNewToken);
$("token-editor").addEventListener("close", () => {
  $<HTMLInputElement>("new-token").value = "";
});
$("token-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = $<HTMLButtonElement>("create-token");
  const version = tokenDialogVersion;
  button.disabled = true;
  $("token-error").textContent = "";
  try {
    const data = new FormData($<HTMLFormElement>("token-form"));
    const result = await request<{ id: string; token: string }>(
      "/api/tokens",
      "POST",
      {
        name: data.get("name"),
        expiresInDays: Number(data.get("days")),
        scopes: data.getAll("scope"),
      },
    );
    if (
      version !== tokenDialogVersion ||
      !$<HTMLDialogElement>("token-editor").open
    ) {
      await request(`/api/tokens/${result.id}`, "DELETE");
    } else $<HTMLInputElement>("new-token").value = result.token;
    await loadTokens();
  } catch (error) {
    if (!$<HTMLDialogElement>("token-editor").open)
      notice(
        "Check API tokens: the request could not be confirmed. Revoke any unused token.",
      );
    $("token-error").textContent =
      error instanceof Error ? error.message : "Token creation failed.";
  } finally {
    button.disabled = false;
  }
});
$("token-list").addEventListener("click", (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
    "[data-revoke-token]",
  );
  if (!button) return;
  button.disabled = true;
  void act(async () => {
    try {
      await request(`/api/tokens/${button.dataset.revokeToken}`, "DELETE");
      await loadTokens();
    } finally {
      button.disabled = false;
    }
  });
});
$("credentials").addEventListener("click", () => openEditor("credential"));
$("new-agent").addEventListener("click", () => openEditor("agent"));
$("editor-fields").addEventListener("click", (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
    "button",
  );
  if (button?.id === "add-rule") {
    $("scope-rules").insertAdjacentHTML("beforeend", scopeRows());
    scopeError();
  }
  if (button?.dataset.removeRule !== undefined) {
    button.closest(".scope-row")?.remove();
  }
});
for (const id of ["close-editor", "cancel-editor"])
  $(id).addEventListener("click", () => $<HTMLDialogElement>("editor").close());
$("search").addEventListener("input", () => {
  runPage = 0;
  render();
});
$("project-filter").addEventListener("change", () => {
  runPage = 0;
  render();
});
window.addEventListener("hashchange", () => {
  detail = undefined;
  runPage = 0;
  tab = "overview";
  void refresh(true);
});
$("content").addEventListener("click", (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
    "button",
  );
  if (!button) return;
  if (button.dataset.saveAttachments) {
    const editor = button.closest(".report-attachments")!;
    const status = editor.querySelector(".attachment-status")!;
    button.disabled = true;
    void request<Finding>(
      `/api/findings/${button.dataset.saveAttachments}/attachments`,
      "PUT",
      {
        attachments: Array.from(
          editor.querySelectorAll<HTMLInputElement>(
            "input[data-attachment]:checked",
          ),
        ).map((input) => ({
          evidenceId: input.value,
          kind: input.dataset.attachment,
        })),
      },
    )
      .then((saved) => {
        status.textContent = "Attachments saved.";
        if (detail)
          detail.findings = detail.findings.map((f) =>
            f.id === saved.id ? saved : f,
          );
        state.findings = state.findings.map((f) =>
          f.id === saved.id ? saved : f,
        );
      })
      .catch((error) => {
        status.textContent = error.message;
      })
      .finally(() => {
        button.disabled = false;
      });
    return;
  }
  if (button.dataset.runPage !== undefined) {
    runPage = Number(button.dataset.runPage);
    render();
    return;
  }
  if (button.dataset.verifyFix) {
    void act(async () => {
      button.disabled = true;
      try {
        const run = await request<Run>(
          `/api/findings/${button.dataset.verifyFix}/verify-fix`,
          "POST",
          {},
        );
        location.hash = `run/${run.id}`;
      } finally {
        button.disabled = false;
      }
    });
    return;
  }
  if (button.dataset.create)
    return openEditor(button.dataset.create === "setup" ? "setup" : "agent");
  if (button.dataset.edit) return openEditor("agent", button.dataset.edit);
  if (button.dataset.copy)
    return openEditor("agent", button.dataset.copy, true);
  if (button.dataset.view) {
    location.hash = `run/${button.dataset.view}`;
    return;
  }
  if (button.dataset.tab) {
    tab = button.dataset.tab;
    render();
    return;
  }
  if (button.dataset.copyFinding) {
    const finding = detail?.findings.find(
      (item) => item.id === button.dataset.copyFinding,
    );
    if (!finding) return;
    void navigator.clipboard
      .writeText(
        `${finding.title}\n\nExpected: ${finding.expected}\nActual: ${finding.actual}\nSurface: ${finding.surface}\nSteps: ${finding.steps}\nVerification: ${finding.verification || "Pending"}`,
      )
      .then(() => notice("Bug report copied."))
      .catch(() => notice("The browser did not permit clipboard access."));
    return;
  }
  if (button.dataset.start) {
    void showPreflight(button.dataset.start);
    return;
  }
  if (button.dataset.deleteAgent) {
    const agent = state.agents.find(
      (item) => item.id === button.dataset.deleteAgent,
    );
    if (
      !confirm(
        `Delete ${agent?.name || "this agent"}? Historical run evidence is retained.`,
      )
    )
      return;
    void act(async () => {
      await request(`/api/agents/${button.dataset.deleteAgent}`, "DELETE");
      location.hash = "agents";
    });
  }
  if (button.dataset.control)
    void act(async () => {
      if (
        button.dataset.control === "close" &&
        !confirm(
          "Close this run after manual review? This does not delete resources or certify cleanup.",
        )
      )
        return;
      button.disabled = true;
      try {
        await request(`/api/runs/${button.dataset.run}/control`, "POST", {
          command: button.dataset.control,
        });
      } finally {
        button.disabled = false;
      }
    });
});
$<HTMLButtonElement>("confirm-start").addEventListener("click", () => {
  const agentId = pendingAgentId;
  if (!agentId) return;
  void act(async () => {
    const button = $<HTMLButtonElement>("confirm-start");
    button.disabled = true;
    try {
      await startAgent(agentId);
    } finally {
      button.disabled = false;
    }
  });
});
$<HTMLDialogElement>("preflight-dialog").addEventListener("close", () => {
  pendingAgentId = "";
});
$("content").addEventListener(
  "toggle",
  (event) => {
    const element = event.target as HTMLDetailsElement;
    if (!element.open || !element.dataset.evidence || element.dataset.loaded)
      return;
    void request<Evidence>(`/api/evidence/${element.dataset.evidence}`)
      .then((e) => {
        const { screenshot, ...observation } = e.observation;
        element.querySelector(".trace-detail")!.innerHTML =
          `<h3>Inputs</h3><pre>${esc(JSON.stringify(e.action, null, 2))}</pre><h3>Result</h3><pre>${esc(JSON.stringify(observation, null, 2))}</pre>${screenshot ? `<a href="/api/evidence/${e.id}/screenshot" target="_blank" rel="noopener">View private screenshot</a>` : ""}`;
        element.dataset.loaded = "true";
      })
      .catch((error) => {
        element.querySelector(".trace-detail")!.textContent =
          error instanceof Error
            ? error.message
            : "Evidence could not be loaded.";
      });
  },
  true,
);
$("editor-fields").addEventListener("change", (event) => {
  const input = event.target as HTMLInputElement;
  if (input.name !== "scheduled") return;
  const fields = $<HTMLFieldSetElement>("schedule-fields");
  fields.hidden = fields.disabled = !input.checked;
});
$("editor-fields").addEventListener("input", (event) => {
  const input = event.target as HTMLElement;
  if (input.closest("#scope-fields") || input.id === "f-mcpTools") scopeError();
});
$("editor-form").addEventListener(
  "invalid",
  (event) => {
    $("editor-form").classList.add("validation-attempted");
    if ((event.target as HTMLElement).closest("#scope-fields"))
      scopeError(
        "Enter a path in the Scope section, or remove the empty rule.",
      );
    let section = (event.target as HTMLElement).closest("details");
    while (section) {
      section.open = true;
      section = section.parentElement?.closest("details") ?? null;
    }
  },
  true,
);
$("editor-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!editing) return;
  if ($<HTMLButtonElement>("save-editor").disabled) return;
  const runNow = (event as SubmitEvent).submitter?.id === "save-run-editor";
  let savedAgentId = "";
  const data = new FormData($<HTMLFormElement>("editor-form"));
  const get = (key: string) => String(data.get(key) || "");
  $<HTMLButtonElement>("save-editor").disabled = true;
  $<HTMLButtonElement>("save-run-editor").disabled = true;
  try {
    if (editing.type === "credential") {
      await request(`/api/projects/${get("projectId")}/credentials`, "PUT", {
        name: get("name"),
        value: get("value"),
      });
      $<HTMLFormElement>("editor-form").reset();
    } else if (editing.type === "project") {
      const project: ProjectInput = {
        name: get("name"),
        origin: get("origin"),
        notes: get("notes"),
        allowLocal: data.has("allowLocal"),
        credentialEnv: get("credentialEnv"),
        mcps: get("mcps") ? JSON.parse(get("mcps")) : [],
      };
      await request("/api/projects", "POST", project);
    } else if (editing.type === "setup") {
      const intervalMinutes = Number(get("intervalMinutes"));
      if (
        intervalMinutes > 0 &&
        !confirm(
          `Schedule this agent every ${intervalMinutes} minutes? Each run can reserve ${Number(get("maxMinutes")) + 10} hosted minutes.`,
        )
      )
        return;
      const saved = await request<{ agent: Agent }>("/api/setup", "POST", {
        project: {
          name: get("projectName"),
          origin: get("projectOrigin"),
          notes: get("projectNotes"),
          allowLocal: data.has("allowLocal"),
          credentialEnv: get("credentialEnv"),
          mcps: [],
        },
        agent: {
          name: get("agentName"),
          task: get("task"),
          role: get("role"),
          rules: readRules(),
          mcpTools: [],
          mode: get("mode"),
          maxFindings: get("mode") === "first" ? 1 : Number(get("maxFindings")),
          maxMinutes: Number(get("maxMinutes")),
          maxActions: Number(get("maxActions")),
          intervalMinutes,
          scheduleWindow: readScheduleWindow(data),
        },
      });
      savedAgentId = saved.agent.id;
    } else {
      const intervalMinutes = Number(get("intervalMinutes"));
      if (
        intervalMinutes > 0 &&
        !confirm(
          `Schedule this agent every ${intervalMinutes} minutes? Each run can reserve ${Number(get("maxMinutes")) + 10} hosted minutes.`,
        )
      )
        return;
      const agent = {
        projectId: get("projectId"),
        name: get("name"),
        task: get("task"),
        role: get("role"),
        rules: readRules(),
        mcpTools: get("mcpTools")
          .split("\n")
          .map((s) => s.trim())
          .filter(Boolean),
        mode: get("mode"),
        maxFindings: get("mode") === "first" ? 1 : Number(get("maxFindings")),
        maxMinutes: Number(get("maxMinutes")),
        maxActions: Number(get("maxActions")),
        intervalMinutes,
        scheduleWindow: readScheduleWindow(data),
      };
      const saved = await request<Agent>(
        editing.id ? `/api/agents/${editing.id}` : "/api/agents",
        editing.id ? "PUT" : "POST",
        agent,
      );
      savedAgentId = saved.id;
      if (editing.copy) location.hash = `agent/${saved.id}`;
    }
    $<HTMLDialogElement>("editor").close();
    if (runNow && savedAgentId) {
      location.hash = `agent/${savedAgentId}`;
      await showPreflight(savedAgentId);
    }
    await refresh();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not save.";
    if (message.includes("Add a test path or MCP tool.")) {
      scopeError(
        "In Scope, add a path with Purpose set to Test." +
          (editing.type === "agent"
            ? " You can also select an MCP tool in Agent options."
            : ""),
      );
      $("form-error").textContent = "Complete the Scope section.";
      $("add-rule").focus();
    } else {
      $("form-error").textContent = message;
    }
  } finally {
    $<HTMLButtonElement>("save-editor").disabled = false;
    $<HTMLButtonElement>("save-run-editor").disabled = false;
  }
});
await refresh();
setInterval(() => void refresh(), 2500);
