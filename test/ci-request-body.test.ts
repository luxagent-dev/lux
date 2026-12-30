import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { jsonBody } from "../src/request-body.ts";
import { UserError } from "../src/user-error.ts";
import {
  directoryInput,
  directorySyncInput,
} from "../src/workspace-directory-inputs.ts";
import {
  workspaceInput,
  workspaceInvitationInput,
} from "../src/workspace-inputs.ts";

for (const { entry, forbidden } of [
  { entry: "./src/request-body.ts", forbidden: "./src/domain.ts" },
  { entry: "./src/workspace-directory.ts", forbidden: "./src/hosted-api.ts" },
  { entry: "./src/workspaces.ts", forbidden: "./src/hosted-api.ts" },
]) {
  test(`${entry} loads without ${forbidden}`, () => {
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { registerHooks } from "node:module";
       const forbidden = import.meta.resolve(${JSON.stringify(forbidden)});
       registerHooks({ resolve(specifier, context, next) {
         const resolved = next(specifier, context);
         if (resolved.url === forbidden)
           throw new Error("Unexpected import of " + forbidden + " from " + context.parentURL);
         return resolved;
       }});
       await import(${JSON.stringify(entry)});`,
      ],
      { cwd: new URL("..", import.meta.url), stdio: "pipe" },
    );
  });
}

test("directory JSON keeps its settings, sync default and parse error", async () => {
  const request = (body: string, sync = false) =>
    new Request(
      `https://lux.example/api/workspace/directory${sync ? "/sync" : ""}`,
      {
        method: sync ? "POST" : "PUT",
        headers: { "content-type": "application/json" },
        body,
      },
    );
  const settings = { enabled: false, roles: { "org:member": "viewer" } };
  assert.deepEqual(
    directoryInput.parse(await jsonBody(request(JSON.stringify(settings)))),
    settings,
  );
  assert.deepEqual(
    directorySyncInput.parse(await jsonBody(request("{}", true))),
    {
      offset: 0,
    },
  );
  await assert.rejects(
    jsonBody(request("{", true)),
    (error: unknown) =>
      error instanceof UserError &&
      error.status === 400 &&
      error.message === "Invalid JSON.",
  );
});

test("workspace JSON keeps name normalization and invitation defaults", async () => {
  const request = (path: string, body: string) =>
    new Request(`https://lux.example/api/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
  assert.deepEqual(
    workspaceInput.parse(
      await jsonBody(request("workspaces", '{"name":" Example "}')),
    ),
    { name: "Example" },
  );
  assert.deepEqual(
    workspaceInvitationInput.parse(
      await jsonBody(
        request("workspace/invitations", '{"email":"Person@example.test"}'),
      ),
    ),
    { email: "person@example.test", role: "operator" },
  );
});
