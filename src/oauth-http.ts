import { OAuthError, uniqueParameters } from "./agent-oauth.ts";
export async function oauthForm(request: Request) {
  if (
    request.headers.get("content-type")?.split(";")[0] !==
    "application/x-www-form-urlencoded"
  )
    throw new OAuthError("invalid_request", "Use form-encoded requests.");
  const reader = request.body?.getReader();
  if (!reader)
    throw new OAuthError("invalid_request", "Supply a request body.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 48000)
        throw new OAuthError(
          "invalid_request",
          "Request body is too large.",
          413,
        );
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  return uniqueParameters(
    new URLSearchParams(Buffer.concat(chunks).toString()),
  );
}
