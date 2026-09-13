// Preloaded only by the browser test child process. Production has no mock switch.
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  if (request.url.startsWith("https://api.openai.com/")) {
    if (
      request.method !== "GET" ||
      !request.url.endsWith("/models/gpt-5.6-luna")
    )
      throw new Error("Unexpected OpenAI call in browser test.");
    const key = request.headers.get("authorization");
    return key === "Bearer sk-test-browser-openai"
      ? Response.json({
          id: "gpt-5.6-luna",
          object: "model",
          owned_by: "test",
          created: 0,
        })
      : Response.json(
          {
            error: {
              message: `Rejected ${key}`,
              type: "authentication_error",
              code: "invalid_api_key",
            },
          },
          { status: 401 },
        );
  }
  return originalFetch(input, init);
};
