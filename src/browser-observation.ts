import type { Observation } from "./domain.ts";

export interface ControlTable {
  columns: string[];
  rows: unknown[][];
}

// Presentation only: the stored observation keeps the original control objects.
// Column names occur once. A column is left out only when it says nothing for
// every control: absent attributes, no ID, not focused, not disabled.
export function compactBrowserEvidence<T extends { observation: Observation }>(
  evidence: T,
): Omit<T, "observation"> & {
  observation: Observation & { controls?: ControlTable };
} {
  const controls = evidence.observation.controls;
  if (!Array.isArray(controls))
    return { ...evidence, observation: { ...evidence.observation } };
  return {
    ...evidence,
    observation: {
      ...evidence.observation,
      controls: controlTable(controls, true),
    },
  };
}
// Some products put the whole page state in every link. A long part after ? or #
// is shown on the first control that has it; later ones name that control.
function sharedLinkState(controls: Record<string, unknown>[]) {
  const shownBy = new Map<string, unknown>();
  return controls.map(({ href, selector }) => {
    const start = typeof href === "string" ? href.search(/[?#]/) : -1;
    if (typeof href !== "string" || start < 0 || href.length - start < 100)
      return href;
    const state = href.slice(start);
    if (shownBy.has(state))
      return `${href.slice(0, start + 1)}(same as ${String(shownBy.get(state))})`;
    shownBy.set(state, selector);
    return href;
  });
}
const EMPTY: Record<string, unknown> = {
  id: "",
  focused: false,
  disabled: false,
};
function controlTable(
  controls: Record<string, unknown>[],
  leaveOutEmpty = false,
): ControlTable {
  const columns = [
    ...new Set(controls.flatMap((control) => Object.keys(control))),
  ].filter(
    (column) =>
      !leaveOutEmpty ||
      controls.some(
        (control) => (control[column] ?? null) !== (EMPTY[column] ?? null),
      ),
  );
  const hrefs = sharedLinkState(controls);
  return {
    columns,
    rows: controls.map((control, index) =>
      columns.map(
        (column) =>
          (column === "href" ? hrefs[index] : control[column]) ?? null,
      ),
    ),
  };
}

// An agent has one run and session, so its results leave them out. One open tab
// and a request's address say what observation.url says. Saved evidence and
// read_evidence keep every field.
export function withoutRepeats(
  view: Pick<
    import("./domain.ts").Evidence,
    "runId" | "contextId" | "phase" | "action" | "observation"
  >,
) {
  const { runId: _run, contextId: _context, phase: _phase, ...rest } = view;
  const { url, tabs, bodyTruncated, blocked, controlRange } = view.observation;
  const range = controlRange as
    | { offset?: number; nextOffset?: number | null }
    | undefined;
  return {
    ...rest,
    ...(url !== undefined && view.action.url === url
      ? { action: { ...view.action, url: undefined } }
      : {}),
    observation: {
      ...view.observation,
      ...(Array.isArray(tabs) && tabs.length === 1 && tabs[0]?.url === url
        ? { tabs: undefined }
        : {}),
      // These matter only when text was cut, a request was blocked, or the
      // page has more controls than this result.
      ...(bodyTruncated === false ? { bodyTruncated: undefined } : {}),
      ...(Array.isArray(blocked) && !blocked.length
        ? { blocked: undefined }
        : {}),
      ...(range && !range.offset && range.nextOffset === null
        ? { controlRange: undefined }
        : {}),
    },
  };
}
export function shellToolText(result: {
  content?: { type: string; text?: string }[];
  isError?: boolean;
}) {
  if (!result.content) return JSON.stringify(result);
  const text = result.content
    .filter((part) => part.type === "text")
    .map((part) => part.text || "")
    .join("\n");
  return result.isError ? `Error: ${text}` : text;
}

// Model output state, independent of immutable saved evidence.
// No baseline / changed frame -> full output, remember the current fields.
// Same frame + equal field -> reference the last output that included that field.
// Same frame + few changed controls -> only those controls, new baseline.
// Changed field / explicit inspect -> include it and replace its baseline.
// Text the agent has already read adds almost no cost, so inspect stays whole.
// The frame ignores the address after ? or #, because many products keep state
// there. A different page is a different frame. Every output has the address.
// Scoped inspect / incomplete / oversized -> full output, no baseline update.
// More than 32 contexts -> evict the oldest; its next output is full again.
type BrowserBaseline = {
  frame: string;
  lastId: string;
  body: { value: string; id: string };
  controls: { value: string; id: string; list: Control[] };
};
type Control = Record<string, unknown>;
const page = (url: unknown) => String(url).replace(/[?#].*$/s, "");

// Controls that differ from the previous output, or undefined when the whole
// list is clearer. Selectors identify controls, so they must be unique.
function controlChanges(before: Control[], after: Control[]) {
  const previous = new Map(before.map((item) => [item.selector, item]));
  const current = new Set(after.map((item) => item.selector));
  if (previous.size !== before.length || current.size !== after.length) return;
  const changed = after.filter(
    (item) =>
      JSON.stringify(previous.get(item.selector)) !== JSON.stringify(item),
  );
  const removed = [...previous.keys()].filter((key) => !current.has(key));
  if ((changed.length + removed.length) * 2 > after.length) return;
  return { changed, removed };
}
const STEPS_BEFORE_NOTE = 25;
export class BrowserObservationPresenter {
  private previous = new Map<string, BrowserBaseline>();
  private steps = new Map<string, number>();

  present(evidence: import("./domain.ts").Evidence): ReturnType<
    BrowserObservationPresenter["presentPage"]
  > & {
    note?: string;
  } {
    const view = this.presentPage(evidence);
    const note = this.repeatedStepsNote(evidence);
    return note ? { ...view, note } : view;
  }

  // An agent waiting for a random entry, or finishing a long task by hand, does
  // not notice how much of its run that takes. Reloads and new identities count
  // towards the same page. A fix check has a set path, so it gets no note.
  private repeatedStepsNote(evidence: import("./domain.ts").Evidence) {
    if (evidence.phase !== "explore" || !evidence.observation.url) return;
    const key = JSON.stringify([
      evidence.runId,
      page(evidence.observation.url),
    ]);
    const steps = (this.steps.get(key) || 0) + 1;
    this.steps.delete(key);
    this.steps.set(key, steps);
    if (this.steps.size > 1000)
      this.steps.delete(this.steps.keys().next().value!);
    if (steps % STEPS_BEFORE_NOTE) return;
    return `You have used ${steps} browser steps on this page. If you are repeating similar steps, or waiting for a certain entry to come up by chance, stop now and test a feature you have not tried. If each step still tests something different, carry on.`;
  }

  private presentPage(evidence: import("./domain.ts").Evidence) {
    const view = compactBrowserEvidence(evidence);
    const observation = evidence.observation;
    const action = String(evidence.action.action);
    const key = JSON.stringify([
      evidence.runId,
      evidence.phase,
      evidence.trace?.sessionId,
      evidence.contextId,
    ]);
    const scoped =
      ["inspect", "accessibility"].includes(action) &&
      (evidence.action.selector || evidence.action.controlOffset);
    if (
      scoped ||
      typeof observation.body !== "string" ||
      !Array.isArray(observation.controls)
    )
      return view;
    const controls = JSON.stringify(observation.controls);
    if (controls.length + observation.body.length > 256000) {
      this.previous.delete(key);
      return view;
    }
    const frame = JSON.stringify([
      page(observation.url),
      observation.viewport,
      Array.isArray(observation.tabs)
        ? observation.tabs.map((tab: { url?: unknown }) => ({
            ...tab,
            url: page(tab.url),
          }))
        : null,
      (observation.controlRange as { offset?: number } | undefined)?.offset,
    ]);
    const previous = this.previous.get(key);
    const next: BrowserBaseline = {
      frame,
      lastId: evidence.id,
      body: { value: observation.body, id: evidence.id },
      controls: {
        value: controls,
        id: evidence.id,
        list: observation.controls,
      },
    };
    const unchanged: Partial<Record<"body" | "controls", string>> = {};
    if (
      previous?.frame === frame &&
      previous.lastId !== evidence.id &&
      ![
        "navigate",
        "reload",
        "back",
        "resize",
        "tab",
        "close_tab",
        "inspect",
        "accessibility",
      ].includes(action)
    ) {
      // The frame includes the window size, so it is the same as before.
      view.observation.viewport = undefined;
      if (previous.body.value === observation.body) {
        view.observation.body = undefined;
        unchanged.body = previous.body.id;
        next.body = previous.body;
      }
      if (previous.controls.value === controls) {
        view.observation.controls = undefined;
        unchanged.controls = previous.controls.id;
        next.controls = previous.controls;
      } else {
        const changes = controlChanges(
          previous.controls.list,
          observation.controls,
        );
        if (changes) {
          view.observation.controls = undefined;
          view.observation.controlChanges = {
            since: previous.lastId,
            ...controlTable(changes.changed),
            removed: changes.removed,
          };
        }
      }
      if (Object.keys(unchanged).length) view.observation.unchanged = unchanged;
    }
    this.previous.delete(key);
    this.previous.set(key, next);
    if (this.previous.size > 32)
      this.previous.delete(this.previous.keys().next().value!);
    return view;
  }
}
