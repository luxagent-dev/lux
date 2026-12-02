// Failures: autocomplete returns while its HTTP request keeps running; timeout
// loses empty-choice fallback; success is aborted early; HTTP failures escape.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import {
  autocompleteChoices,
  discordSuggestions,
} from "../src/discord-suggestions.ts";
import { LuxDiscordAPI } from "../src/discord-commands.ts";

test("autocomplete cancels its HTTP read before returning timeout choices", async () => {
  let mode: "slow" | "fast" | "error" = "slow";
  let aborted = 0;
  let onClose: (() => void) | undefined;
  const closed = new Promise<void>((resolve) => {
    onClose = resolve;
  });
  const server = createServer((_request, response) => {
    const timer = setTimeout(
      () => response.writeHead(200).end(JSON.stringify({ items: [] })),
      500,
    );
    response.once("close", () => {
      clearTimeout(timer);
      if (!response.writableFinished) aborted++;
      onClose?.();
    });
    if (mode !== "slow") {
      clearTimeout(timer);
      response.setHeader("Content-Type", "application/json");
      response.writeHead(mode === "error" ? 503 : 200).end(
        JSON.stringify(
          mode === "error"
            ? { error: "Unavailable" }
            : {
                items: [
                  {
                    id: "agent",
                    name: "Checkout",
                    projectOrigin: "https://example.test",
                  },
                ],
              },
        ),
      );
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  const api = new LuxDiscordAPI(
    `http://127.0.0.1:${address.port}`,
    "lux_" + "a".repeat(43),
  );
  const errors: unknown[] = [];
  const load = (signal: AbortSignal) =>
    discordSuggestions(
      api,
      { subcommand: "run", option: "agent", query: "Checkout" },
      signal,
    );
  try {
    assert.deepEqual(
      await autocompleteChoices(load, (e) => errors.push(e), 60),
      [],
    );
    await Promise.race([
      closed,
      new Promise((resolve) => setTimeout(resolve, 100)),
    ]);
    assert.equal(aborted, 1, "deadline must cancel the owner API request");
    assert.equal(errors.length, 1);
    mode = "fast";
    const choices = await autocompleteChoices(
      load,
      (e) => errors.push(e),
      1000,
    );
    assert.equal(choices[0]?.value, "agent");
    assert.equal(errors.length, 1);
    mode = "error";
    assert.deepEqual(
      await autocompleteChoices(load, (e) => errors.push(e), 1000),
      [],
    );
    assert.equal(errors.length, 2);
    await mkdir("test-results", { recursive: true });
    await writeFile(
      "test-results/discord-suggestion-cancellation.json",
      JSON.stringify({
        command: "node --test test/discord-suggestion-cancellation.test.ts",
        abortedRequests: aborted,
        successfulChoices: choices.length,
        timeoutReturnedEmpty: true,
      }) + "\n",
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
