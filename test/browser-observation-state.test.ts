// Failure cases: stale references across runs, identities, navigation or tabs;
// changed errors/controls disappear; a scoped read poisons the full-page baseline;
// self references, mutable stored evidence, unbounded retained snapshots, and
// explicit inspections that still omit details.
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

test("new contexts and explicit inspections always provide full observations", () => {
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
