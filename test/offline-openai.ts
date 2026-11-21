import { MODEL_IDS } from "../src/models.ts";

// Test preload only. Individual vendor tests replace fetch for authentication,
// access failures, usage and sessions. Unmocked model discovery is synthetic;
// every other OpenAI operation fails before credentials can leave this process.
const transport = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname !== "api.openai.com") return transport(input, init);
  const request = new Request(input, init);
  const model = /^\/v1\/models\/([^/]+)$/.exec(url.pathname)?.[1];
  if (
    request.method === "GET" &&
    model &&
    MODEL_IDS.includes(model as (typeof MODEL_IDS)[number])
  )
    return Response.json({
      id: model,
      object: "model",
      owned_by: "offline-test",
      created: 0,
    });
  throw new Error(
    `Offline tests require a synthetic OpenAI transport for ${request.method} ${url.pathname}.`,
  );
};
