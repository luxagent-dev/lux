// Failures: a published alias is rejected; unknown or retired IDs are accepted;
// defaults and agent validation diverge; Discord exceeds 25 options or omits a
// provider; run snapshots use another model's price; Gemini caps use Hydrogen's
// rate for more expensive models. Synthetic requests never start paid work.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentSchema, projectSchema } from "../src/domain.ts";
import { launchDefaultsSchema } from "../src/launch-defaults.ts";
import { MODEL_IDS, MODELS, modelPrice, modelProvider } from "../src/models.ts";
import { agentForm, agentFormCommand } from "../src/discord-forms.ts";
import {
  GoogleAgentsAPI,
  memoryGoogleJournal,
} from "../src/google-provider.ts";
import { createLux } from "./local-server.ts";

const published = {
  openai: [
    "gpt-6.2-astra",
    "gpt-6.2-sol",
    "gpt-6-astra",
    "gpt-6.1-sol",
    "gpt-6.1-terra",
    "gpt-6-luna",
    "gpt-6-sol",
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-5.6-luna",
    "gpt-5.5",
    "gpt-5.5-pro",
    "gpt-5.4",
    "gpt-5.4-mini",
    "gpt-5.2",
  ],
  anthropic: [
    "claude-fable-5-2",
    "claude-fable-5-1",
    "claude-fable-5",
    "claude-mythos-5-2",
    "claude-mythos-5-1",
    "claude-mythos-5",
    "claude-opus-5-5",
    "claude-opus-5",
    "claude-opus-4-8",
    "claude-opus-4-7",
    "claude-opus-4-6",
    "claude-sonnet-5-5",
    "claude-sonnet-5",
    "claude-sonnet-4-6",
    "claude-haiku-5-5",
    "claude-haiku-4-5-20251001",
  ],
  google: [
    "gemini-4-carbon",
    "gemini-4-argon",
    "gemini-4-neon",
    "gemini-4-hydrogen",
    "gemini-3.8-flash",
    "gemini-3.6-flash",
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
    "gemini-3.1-pro-preview",
    "gemini-3-flash-preview",
    "gemini-2.5-flash-lite",
  ],
};

test("published models survive API saves, Discord forms and run snapshots", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-catalog-"));
  const app = await createLux({ directory, port: 0, worker: false });
  const receipts: unknown[] = [];
  try {
    const state = await (await fetch(app.origin + "/api/state")).json();
    const project = app.store.insert(
      "project",
      projectSchema.parse({ origin: "https://example.com" }),
    );
    assert.deepEqual(
      [...MODEL_IDS].sort(),
      Object.values(published).flat().sort(),
    );
    for (const [provider, ids] of Object.entries(published)) {
      for (const model of ids) {
        assert.equal(modelProvider(model), provider);
        assert.equal(launchDefaultsSchema.parse({ model }).model, model);
        const response = await fetch(app.origin + "/api/agents", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-lux-csrf": state.csrf,
            origin: app.origin,
          },
          body: JSON.stringify({ projectId: project.id, model }),
        });
        assert.equal(response.status, 201, await response.clone().text());
        const agent = await response.json();
        const modal = agentForm("model", agent).toJSON();
        const selects = modal.components.flatMap((label: any) =>
          label.component?.options ? [label.component] : [],
        );
        assert(selects.every((s: any) => s.options.length <= 25));
        assert(
          selects.some((s: any) =>
            s.options.some((o: any) => o.value === model),
          ),
        );
        const command = agentFormCommand(
          modal.custom_id,
          () => "",
          (id) => (id === `model_${provider}` ? [model] : []),
        );
        assert.equal(
          JSON.parse(command.slice(command.indexOf("{"))).values.model,
          model,
        );
        const run = await app.runner.startRun(agent.id);
        assert.equal(run.model, model);
        assert.deepEqual(
          run.billing?.modelPrice,
          modelPrice(model as (typeof MODEL_IDS)[number]),
        );
        assert(MODELS[model as (typeof MODEL_IDS)[number]].input > 0);
        app.store.update("run", run.id, { state: "completed" });
        receipts.push({
          model,
          provider,
          price: run.billing?.modelPrice,
          saved: true,
        });
      }
    }
    for (const model of [
      "anything",
      "gpt-5.4-pro",
      "gpt-5.2-pro",
      "claude-opus-4-20250514",
      "gemini-3-pro-image",
      "gpt-image-2.6-flare",
    ]) {
      assert(!agentSchema.safeParse({ projectId: project.id, model }).success);
      assert(!launchDefaultsSchema.safeParse({ model }).success);
    }
    await mkdir("test-results/model-catalog", { recursive: true });
    await writeFile(
      "test-results/model-catalog/receipt.json",
      JSON.stringify(
        {
          command: "node --test test/model-catalog.test.ts",
          paidCalls: 0,
          models: receipts,
        },
        null,
        2,
      ),
    );
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Gemini token ceilings follow each selected model's maximum rate", async (t) => {
  let selected = "";
  const caps: { model: string; cap: number }[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method === "DELETE") return Response.json({});
      if (request.url.endsWith("/environments"))
        return Response.json({ id: "env-test" });
      if (request.url.endsWith("/interactions")) {
        const body: any = await request.json();
        assert.equal(body.agent_config.model, selected);
        const price = modelPrice(selected as (typeof MODEL_IDS)[number]);
        const maxRate = Math.max(
          price.inputMicrosPerMillion,
          price.outputMicrosPerMillion,
        );
        const cap = Number(body.agent_config.max_total_tokens);
        assert((cap * maxRate) / 1e6 <= 950000);
        caps.push({ model: selected, cap });
        return Response.json({
          id: "int-test",
          status: "completed",
          created: "2026-11-29T00:00:00Z",
          steps: [],
        });
      }
      if (request.url.endsWith("/interactions/int-test"))
        return Response.json({
          id: "int-test",
          status: "completed",
          created: "2026-11-29T00:00:00Z",
          steps: [],
        });
      throw Error("Unexpected provider request: " + request.url);
    },
  );
  for (const model of published.google) {
    selected = model;
    const api = new GoogleAgentsAPI("synthetic", memoryGoogleJournal());
    const session = await api.create("test", [], "test", model, model, model);
    await api.delete(session.id);
  }
  assert.equal(caps.length, published.google.length);
});
