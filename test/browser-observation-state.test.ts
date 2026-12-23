// Failure cases: stale references across runs, identities, navigation or tabs;
// changed errors/controls disappear; a scoped read poisons the full-page baseline;
// self references, mutable stored evidence, and unbounded retained snapshots.
// Inspecting right after an action: part of the page is left out, so the agent
// must ask twice; the next action no longer refers to the inspected page.
// Leaving out empty columns: a disabled, focused or named control loses it.
// Repeated steps on one page: the agent is not told; reloading, a new identity
// or another query hides the repetition; a fix check or another page gets the
// note; the note replaces page content, comes with every step, or is saved.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { BrowserObservationPresenter } from "../src/browser-observation.ts";
import type { Evidence } from "../src/domain.ts";

function observation(change: Partial<Evidence> = {}): Evidence {
  return {
    id: randomUUID(),
    runId: "run",
    contextId: "identity",
    phase: "explore",
    createdAt: new Date().toISOString(),
    kind: "browser",
    action: { action: "press" },
    observation: {
      url: "https://example.test/",
      body: "Ready",
      controls: [
        { selector: "#save", tag: "button", text: "Save", disabled: false },
      ],
      viewport: { width: 800, height: 600 },
      tabs: [{ index: 0, url: "https://example.test/", active: true }],
    },
    ...change,
  };
}

test("unchanged fields refer to visible full observations and changed fields remain visible", () => {
  const presenter = new BrowserObservationPresenter();
  const first = observation();
  assert.equal(presenter.present(first).observation.body, "Ready");
  const before = JSON.stringify(first);
  const same = observation();
  const second = presenter.present(same);
  assert.equal(second.observation.body, undefined);
  assert.equal(second.observation.controls, undefined);
  assert.deepEqual(second.observation.unchanged, {
    body: first.id,
    controls: first.id,
  });
  assert.equal(JSON.stringify(first), before);
  const changed = observation({
    observation: {
      ...first.observation,
      body: "Unexpected validation error",
      dialog: { type: "alert", message: "Failure" },
    },
  });
  const error = presenter.present(changed);
  assert.equal(error.observation.body, "Unexpected validation error");
  assert.deepEqual(error.observation.dialog, changed.observation.dialog);
  assert.deepEqual(error.observation.unchanged, { controls: first.id });
  const again = presenter.present(
    observation({ observation: changed.observation }),
  );
  assert.deepEqual(again.observation.unchanged, {
    body: changed.id,
    controls: first.id,
  });
  const controlChange = presenter.present(
    observation({
      observation: {
        ...changed.observation,
        controls: [{ selector: "#save", disabled: true }],
      },
    }),
  );
  assert(controlChange.observation.controls);
  assert.equal(controlChange.observation.body, undefined);
  assert.equal(presenter.present(same).observation.body, "Ready");
});

test("new contexts, page changes and inspects always provide full observations", () => {
  const first = observation();
  for (const changed of [
    { runId: "other" },
    { contextId: "other" },
    {
      observation: { ...first.observation, url: "https://example.test/other" },
    },
    {
      observation: {
        ...first.observation,
        viewport: { width: 390, height: 800 },
      },
    },
    {
      observation: {
        ...first.observation,
        tabs: [{ index: 1, url: "https://example.test/", active: true }],
      },
    },
    ...[
      "navigate",
      "reload",
      "resize",
      "tab",
      "close_tab",
      "inspect",
      "accessibility",
    ].map((action) => ({ action: { action } })),
  ]) {
    const presenter = new BrowserObservationPresenter();
    presenter.present(first);
    const output = presenter.present(observation(changed));
    assert.equal(output.observation.body, "Ready");
    assert(output.observation.controls);
    assert.equal(output.observation.unchanged, undefined);
  }
  const presenter = new BrowserObservationPresenter();
  presenter.present(first);
  assert.equal(presenter.present(first).observation.body, "Ready");
  presenter.present(
    observation({
      action: { action: "inspect", selector: "#small" },
      observation: {
        ...first.observation,
        body: "Small section",
        controls: [],
      },
    }),
  );
  assert.deepEqual(presenter.present(observation()).observation.unchanged, {
    body: first.id,
    controls: first.id,
  });
});

test("observation memory is bounded and eviction safely restores full output", () => {
  const presenter = new BrowserObservationPresenter();
  presenter.present(observation());
  for (let index = 0; index < 40; index++)
    presenter.present(observation({ contextId: `identity-${index}` }));
  const result = presenter.present(observation());
  assert.equal(result.observation.body, "Ready");
  assert(result.observation.controls);
});

test("oversized or incomplete observations use complete output without retained baselines", () => {
  const presenter = new BrowserObservationPresenter();
  const huge = {
    url: "https://example.test/",
    body: "Ready",
    controls: [{ selector: "#large", href: "x".repeat(300000) }],
  };
  presenter.present(observation({ observation: huge }));
  assert(
    presenter.present(observation({ observation: huge })).observation.controls,
  );
  const incomplete = {
    url: "https://example.test/",
    dialog: { type: "alert", message: "Attention" },
  };
  assert.deepEqual(
    presenter.present(observation({ observation: incomplete })).observation
      .dialog,
    incomplete.dialog,
  );
});

test("one inspect shows the whole page, and the next action shows only changes", () => {
  const presenter = new BrowserObservationPresenter();
  const first = observation();
  presenter.present(first);
  const inspected = observation({ action: { action: "inspect" } });
  const full = presenter.present(inspected).observation;
  assert.equal(full.body, "Ready");
  assert(full.controls);
  assert.equal(full.unchanged, undefined);
  assert.equal(full.controlChanges, undefined);
  assert.equal(full.note, undefined);
  const next = presenter.present(observation()).observation;
  assert.deepEqual(next.unchanged, {
    body: inspected.id,
    controls: inspected.id,
  });
});

test("a control table leaves out only columns that say nothing", () => {
  const control = {
    selector: "#a",
    focused: false,
    tag: "button",
    id: "",
    name: null,
    label: "",
    disabled: false,
    text: "",
  };
  const table = (controls: Record<string, unknown>[]) => {
    const view = new BrowserObservationPresenter().present(
      observation({
        observation: {
          url: "https://example.test/",
          body: "Ready",
          controls,
        },
      }),
    );
    return view.observation.controls as { columns: string[]; rows: unknown[] };
  };
  assert.deepEqual(table([control, { ...control, selector: "#b" }]), {
    columns: ["selector", "tag", "label", "text"],
    rows: [
      ["#a", "button", "", ""],
      ["#b", "button", "", ""],
    ],
  });
  assert.deepEqual(
    table([
      control,
      { ...control, selector: "#b", focused: true, name: "q", disabled: true },
    ]).columns,
    ["selector", "focused", "tag", "name", "label", "disabled", "text"],
  );
});

test("an exploring agent is told each time it has spent 25 steps on one page", () => {
  const presenter = new BrowserObservationPresenter();
  const visit = (path: string, change: Partial<Evidence> = {}) => {
    const evidence = observation(change);
    evidence.observation.url = `https://example.test${path}`;
    const before = JSON.stringify(evidence);
    const view = presenter.present(evidence);
    assert.equal(JSON.stringify(evidence), before);
    return view;
  };
  const noted: number[] = [];
  for (let step = 1; step <= 50; step++) {
    const view = visit(`/rush?round=${step}`, {
      contextId: `identity-${step % 3}`,
      action: { action: step % 5 ? "click" : "navigate" },
    });
    if (view.note) {
      noted.push(step);
      assert.match(view.note, new RegExp(`${step} browser steps`));
      assert.equal(view.id !== undefined, true);
    }
    if (step < 25) assert.equal(visit("/other").note, undefined);
  }
  assert.deepEqual(noted, [25, 50]);
  for (let step = 0; step < 60; step++)
    assert.equal(visit("/check", { phase: "verify" }).note, undefined);
});
