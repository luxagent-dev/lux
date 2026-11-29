import { MODEL_IDS, modelProvider } from "../src/models.ts";

// Test preload only. Individual vendor tests replace fetch for authentication,
// access failures, usage and sessions. Unmocked model discovery is synthetic;
// every other OpenAI operation fails before credentials can leave this process.
const transport = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (!["api.openai.com", "api.anthropic.com"].includes(url.hostname))
    return transport(input, init);
  const request = new Request(input, init);
  const model = /^\/v1\/models\/([^/]+)$/.exec(url.pathname)?.[1];
  if (
    request.method === "GET" &&
    url.hostname === "api.openai.com" &&
    model &&
    modelProvider(model) === "openai" &&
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
