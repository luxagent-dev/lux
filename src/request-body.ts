import { UserError } from "./user-error.ts";

export async function jsonBody(request: Request, limit = 128000) {
  if (!request.headers.get("content-type")?.startsWith("application/json"))
    throw new UserError("Use JSON requests.", 415);
  const reader = request.body?.getReader();
  if (!reader) throw new UserError("Request body is required.");
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (!(size <= limit)) throw new UserError("Request body too large.", 413);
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
