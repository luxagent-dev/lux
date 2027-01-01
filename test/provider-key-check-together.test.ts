// Failures: checking a key asks about the model and then about agent access, and
// every start of a run waits for both; a key without agent access passes; a
// refused model is hidden by another failure; a model that is only busy counts
// as a refused key, or a busy list of sessions does not.
import test from "node:test";
import assert from "node:assert/strict";
import {
  ModelAccessThrottle,
  validateProviderKey,
} from "../src/account-provider-keys.ts";
import { workTogether } from "./work-together.ts";

test("a provider key's model and agent access are checked together", async (t) => {
  const answers = workTogether();
  let asked: string[] = [];
  // What a path answers instead of success, and whether it waits for the other.
  let refuse: Record<string, { status: number; type: string }> = {};
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const { pathname } = new URL(new Request(input, init).url);
      const name = ["environments", "sessions", "models"].find((part) =>
        pathname.includes(part),
      )!;
      asked.push(name);
      const refused = refuse[name];
      // A refusal comes before the other answer.
      if (!refused) await answers.work();
      return refused
        ? Response.json(
            {
              type: "error",
              error: {
                type: refused.type,
                code: refused.status,
                status: refused.type,
                message: "Refused",
              },
            },
            {
              status: refused.status,
              headers: { "x-should-retry": "false", "retry-after": "1" },
            },
          )
        : Response.json({ id: "model", data: [], has_more: false });
    },
  );
  for (const { provider, access, model, busy } of [
    {
      provider: "anthropic" as const,
      access: "sessions",
      model: "claude-sonnet-5-5",
      busy: "rate_limit_error",
    },
    {
      provider: "google" as const,
      access: "environments",
      model: "gemini-3.6-flash",
      busy: "RESOURCE_EXHAUSTED",
    },
  ]) {
    const check = (name?: string) => {
      asked = [];
      return validateProviderKey(provider, "sk-test-key", name);
    };
    for (const name of [undefined, model]) {
      refuse = {};
      answers.expect(2);
      await check(name);
      assert.equal(answers.most, 2, provider);
      assert.deepEqual(asked.toSorted(), ["models", access].toSorted());
      for (const part of ["models", access]) {
        refuse = { [part]: { status: 403, type: "permission_error" } };
        await assert.rejects(
          check(name),
          (error: Error & { status?: number }) =>
            error.status === 422 &&
            !(error instanceof ModelAccessThrottle) &&
            /rejected the key or managed-agent access/.test(error.message),
        );
      }
    }
    // The model's answer decides, whichever comes first.
    refuse = {
      models: { status: 403, type: "permission_error" },
      [access]: { status: 429, type: busy },
    };
    await assert.rejects(
      check(model),
      (error) => !(error instanceof ModelAccessThrottle),
    );
    refuse = {
      models: { status: 429, type: busy },
      [access]: { status: 403, type: "permission_error" },
    };
    await assert.rejects(check(model), ModelAccessThrottle);
  }
});
