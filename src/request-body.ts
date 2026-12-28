import { ensure, UserError } from "./domain.ts";

export async function jsonBody(request: Request, limit = 128000) {
  ensure(
    request.headers.get("content-type")?.startsWith("application/json"),
    "Use JSON requests.",
    415,
  );
  const reader = request.body?.getReader();
  ensure(reader, "Request body is required.");
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      ensure(size <= limit, "Request body too large.", 413);
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    throw new UserError("Invalid JSON.");
  }
}
