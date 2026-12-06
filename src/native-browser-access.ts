import * as z from "zod";
import { ensure, UserError } from "./domain.ts";
import type { Run } from "./domain.ts";
import { seal, unseal } from "./secrets.ts";
import { runLimits } from "./run-limits.ts";

const prefix = "lux_browser_";
const context = "lux:native-browser:v1";
const claimsSchema = z
  .object({
    owner: z.string().min(1).max(200),
    runId: z.string().uuid(),
    attempt: z.string().uuid(),
    expires: z.number().int().positive(),
  })
  .strict();

export function nativeBrowserToken(owner: string, run: Run) {
  const claims = claimsSchema.parse({
    owner,
    runId: run.id,
    attempt: run.sessionAttempt,
    expires:
      Date.parse(run.continuation?.createdAt || run.createdAt) +
      (runLimits(run).minutes + 10) * 60000,
  });
  return (
    prefix +
    Buffer.from(seal(JSON.stringify(claims), context), "base64").toString(
      "base64url",
    )
  );
}

export function nativeBrowserAuthorization(token: string, runId: string) {
  try {
    ensure(
      token.startsWith(prefix) && token.length < 4096,
      "Invalid browser authorization.",
      401,
    );
    const decoded = Buffer.from(
      token.slice(prefix.length),
      "base64url",
    ).toString("base64");
    const claims = claimsSchema.parse(JSON.parse(unseal(decoded, context)));
    ensure(
      claims.runId === runId && claims.expires > Date.now(),
      "Browser authorization expired or invalid.",
      401,
    );
    return claims;
  } catch {
    throw new UserError("Browser authorization expired or invalid.", 401);
  }
}
