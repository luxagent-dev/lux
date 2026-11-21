// Origins and login forms are untrusted. Never send saved credentials to an
// unapproved origin, unknown required field, or unsupported sign-in method.
import test from "node:test";
import assert from "node:assert/strict";
import { browserApprovalResponses } from "../src/hosted-browser-access.ts";
import type { AgentSession } from "openai/resources/beta/agents/agents";

test("browser origin decisions and login fields stay bound to approved targets", () => {
  const request = (value: unknown) =>
    ({
      required_actions: [
        {
          type: "computer_use_approval_request",
          request_id: "request",
          turn_id: "turn",
          request: value,
        },
      ],
    }) as AgentSession;
  const respond = (value: unknown) =>
    browserApprovalResponses(request(value), ["https://example.com"], {
      username: "tester",
      password: "private",
    })[0]!.response;
  assert.deepEqual(
    respond({ type: "browser_origin_access", origin: "https://example.com" }),
    { type: "browser_origin_access", decision: "approve" },
  );
  for (const origin of [
    "https://example.com.evil.test",
    "https://evil.test",
    "http://example.com",
    "not a URL",
  ])
    assert.deepEqual(respond({ type: "browser_origin_access", origin }), {
      type: "browser_origin_access",
      decision: "deny",
    });
  const form = {
    type: "browser_authentication",
    credential_origin: "https://example.com",
    options: [],
    fields: [
      { id: "email", type: "email", label: "Email", required: true },
      { id: "pass", type: "password", label: "Password", required: true },
    ],
  };
  assert.deepEqual(respond(form), {
    type: "browser_authentication",
    action: "submit",
    fields: [
      { field_id: "email", value: "tester" },
      { field_id: "pass", value: "private" },
    ],
  });
  for (const bad of [
    { ...form, credential_origin: "https://evil.test" },
    {
      ...form,
      fields: [
        ...form.fields,
        { id: "otp", type: "text", label: "Verification code", required: true },
      ],
    },
    {
      ...form,
      fields: [],
      options: [{ id: "oauth", label: "Google", field_ids: [] }],
    },
  ])
    assert.deepEqual(respond(bad), {
      type: "browser_authentication",
      action: "cancel",
    });
  assert.deepEqual(
    browserApprovalResponses(request(form), ["https://example.com"])[0]!
      .response,
    { type: "browser_authentication", action: "cancel" },
  );
});
