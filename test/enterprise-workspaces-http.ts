// Failure cases: a selected workspace bypasses membership, idempotency receipts
// cross tenants, invitations go to an unverified identity, repeated acceptance
// duplicates membership, an invitation demotes a member, transfer removes the
// last owner, or user deletion destroys company data. Exercise real HTTP
// handlers and PostgreSQL throughout.
import "./clerk-accounts.ts";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { PostgresStore } from "../src/postgres.ts";
import { hostedAPI, csrf, failure } from "../src/hosted-api.ts";
import { sessionRequest } from "../src/customer-requests.ts";
import { digest } from "../src/secrets.ts";

assert(
  process.env.DATABASE_URL?.includes("/lux_test_"),
  "Use a disposable database.",
);
process.env.APP_ORIGIN = "http://localhost:3100";
process.env.LUX_CSRF_SECRET = randomBytes(32).toString("hex");
process.env.LUX_ENCRYPTION_KEY = randomBytes(32).toString("base64");
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const alice = `user_alice_${randomUUID().replaceAll("-", "")}`;
const bob = `user_bob_${randomUUID().replaceAll("-", "")}`;
const outsider = `user_outsider_${randomUUID().replaceAll("-", "")}`;
const receipt: unknown[] = [];
async function call(
  user: string,
  path: string,
  method = "GET",
  body?: unknown,
  workspace?: string,
) {
  const owner = `clerk:${user}`;
  const request = new Request(`${process.env.APP_ORIGIN}/api${path}`, {
    method,
    headers: {
      origin: process.env.APP_ORIGIN!,
      "content-type": "application/json",
      "x-lux-csrf": csrf(workspace || owner),
      ...(workspace ? { "x-lux-workspace": workspace } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let response: Response;
  try {
    response = await sessionRequest(request, owner, (buffered, store) =>
      hostedAPI(buffered, owner, undefined, store, {
        userId: user,
        email: `${user}@example.test`,
      }),
    );
  } catch (error) {
    response = failure(error);
  }
  const data = await response.json();
  receipt.push({ user, path, method, workspace, status: response.status });
  return { status: response.status, data };
}
try {
  await migrate(pool);
  const personal = await call(alice, "/workspaces");
  assert.equal(personal.status, 200);
  assert(
    personal.data.workspaces.some(
      (w: { owner: string }) => w.owner === `clerk:${alice}`,
    ),
  );
  const created = await call(alice, "/workspaces", "POST", { name: "Acme" });
  assert.equal(created.status, 201);
  const workspace = created.data.owner as string;
  assert(workspace.startsWith("workspace:"));
  assert.equal(
    (await call(outsider, "/state", "GET", undefined, workspace)).status,
    403,
  );
  const project = await call(
    alice,
    "/projects",
    "POST",
    { name: "Checkout", origin: "https://example.test" },
    workspace,
  );
  assert.equal(project.status, 201);
  assert.equal((await call(alice, `/projects/${project.data.id}`)).status, 404);
  const invited = await call(
    alice,
    "/workspace/invitations",
    "POST",
    { email: `${bob}@example.test`, role: "admin" },
    workspace,
  );
  assert.equal(invited.status, 201);
  const token = invited.data.token;
  const pending = await call(alice, "/workspace", "GET", undefined, workspace);
  assert.deepEqual(
    pending.data.invitations.map(
      (i: { email: string; role: string; invitedBy: string }) => [
        i.email,
        i.role,
        i.invitedBy,
      ],
    ),
    [[`${bob}@example.test`, "admin", `${alice}@example.test`]],
  );
  const outsiderPreview = await call(
    outsider,
    "/workspace/invitations/preview",
    "POST",
    { token },
  );
  assert.equal(outsiderPreview.status, 200);
  assert.equal(outsiderPreview.data.workspaceName, "Acme");
  assert.equal(outsiderPreview.data.status, "pending");
  assert.equal(outsiderPreview.data.emailMatches, false);
  const bobPreview = await call(bob, "/workspace/invitations/preview", "POST", {
    token,
  });
  assert.equal(bobPreview.data.emailMatches, true);
  assert.equal(bobPreview.data.role, "admin");
  assert.equal(bobPreview.data.invitedBy, `${alice}@example.test`);
  assert.equal(
    (
      await call(bob, "/workspace/invitations/preview", "POST", {
        token: "x".repeat(43),
      })
    ).status,
    404,
  );
  assert.equal(
    (await call(outsider, "/workspace/invitations/accept", "POST", { token }))
      .status,
    403,
  );
  assert.equal(
    (await call(bob, "/workspace/invitations/accept", "POST", { token }))
      .status,
    200,
  );
  assert.equal(
    (await call(bob, "/workspace/invitations/accept", "POST", { token }))
      .status,
    200,
  );
  assert.equal(
    (await call(bob, "/workspace/invitations/preview", "POST", { token })).data
      .status,
    "joined",
  );
  assert.equal(
    (await call(outsider, "/workspace/invitations/preview", "POST", { token }))
      .data.status,
    "accepted",
  );
  const profile = { name: "Alex Johnson", photo: null };
  assert.equal(
    (await call(bob, "/workspace/profile", "PUT", profile, workspace)).status,
    200,
  );
  assert.deepEqual((await call(bob, "/workspaces")).data.profile, profile);
  assert.equal(
    (await call(alice, "/workspaces", "GET", undefined, workspace)).data
      .profile,
    undefined,
  );
  for (const invalid of [
    { ...profile, name: "  " },
    { ...profile, photo: "https://example.org/photo.png" },
    { ...profile, owner: "clerk:" + alice },
  ])
    assert.equal(
      (await call(bob, "/workspace/profile", "PUT", invalid, workspace)).status,
      400,
    );
  assert.deepEqual(
    (await call(bob, "/workspaces", "GET", undefined, workspace)).data.profile,
    profile,
  );
  const members = await call(alice, "/workspace", "GET", undefined, workspace);
  assert.equal(members.data.members.length, 2);
  const bobMember = members.data.members.find(
    (m: { actor: string }) => m.actor === `clerk:${bob}`,
  );
  assert.equal(
    (
      await call(
        bob,
        `/projects/${project.data.id}`,
        "GET",
        undefined,
        workspace,
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await call(
        alice,
        "/workspace/transfer",
        "POST",
        { memberId: bobMember.id },
        workspace,
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await call(
        alice,
        `/workspace/members/${bobMember.id}`,
        "DELETE",
        undefined,
        workspace,
      )
    ).status,
    409,
  );
  const aliceMember = members.data.members.find(
    (m: { actor: string }) => m.actor === `clerk:${alice}`,
  );
  assert.equal(
    (
      await call(
        bob,
        `/workspace/members/${aliceMember.id}`,
        "DELETE",
        undefined,
        workspace,
      )
    ).status,
    200,
  );
  assert.equal(
    (await call(alice, "/state", "GET", undefined, workspace)).status,
    403,
  );
  assert.equal(
    (await new PostgresStore(workspace, pool).get("project", project.data.id))
      .name,
    "Checkout",
  );
  // The join page reads an invitation while another company workspace is open.
  // A viewer there must still see and accept invitations to other workspaces.
  const globex = (
    await call(outsider, "/workspaces", "POST", { name: "Globex" })
  ).data.owner as string;
  const viewerInvite = await call(
    outsider,
    "/workspace/invitations",
    "POST",
    { email: `${bob}@example.test`, role: "viewer" },
    globex,
  );
  assert.equal(
    (
      await call(bob, "/workspace/invitations/accept", "POST", {
        token: viewerInvite.data.token,
      })
    ).status,
    200,
  );
  const initech = (
    await call(alice, "/workspaces", "POST", { name: "Initech" })
  ).data.owner as string;
  const nextInvite = await call(
    alice,
    "/workspace/invitations",
    "POST",
    { email: `${bob}@example.test` },
    initech,
  );
  const previewFromViewer = await call(
    bob,
    "/workspace/invitations/preview",
    "POST",
    { token: nextInvite.data.token },
    globex,
  );
  assert.equal(previewFromViewer.status, 200, previewFromViewer.data.error);
  assert.equal(previewFromViewer.data.workspaceName, "Initech");
  assert.equal(previewFromViewer.data.status, "pending");
  assert.equal(
    (
      await call(
        bob,
        "/workspace/invitations/accept",
        "POST",
        { token: nextInvite.data.token },
        globex,
      )
    ).status,
    200,
  );
  // An invitation never changes an existing member's role. Otherwise the
  // owner could accept a viewer invitation and leave no administrators.
  const ownerInvite = await call(
    alice,
    "/workspace/invitations",
    "POST",
    { email: `${alice}@example.test`, role: "viewer" },
    initech,
  );
  assert.equal(ownerInvite.status, 409);
  assert.match(ownerInvite.data.error, /already a member/);
  assert.equal(
    (
      await call(
        alice,
        "/workspace/invitations",
        "POST",
        { email: `${bob}@example.test`, role: "admin" },
        initech,
      )
    ).status,
    409,
  );
  // An invitation sent before someone joined, or to another address on the
  // same account, can still reach an existing member.
  const staleToken = randomBytes(32).toString("base64url");
  await pool.query(
    "INSERT INTO lux_workspace_invitations(id,owner,email,token_hash,created_by,expires_at,role) VALUES($1,$2,$3,$4,$5,now()+interval '7 days','viewer')",
    [
      randomUUID(),
      initech,
      `${alice}@example.test`,
      digest(staleToken),
      `clerk:${alice}`,
    ],
  );
  assert.equal(
    (
      await call(alice, "/workspace/invitations/accept", "POST", {
        token: staleToken,
      })
    ).status,
    200,
  );
  const afterStale = await call(alice, "/workspace", "GET", undefined, initech);
  assert.equal(afterStale.data.role, "admin");
  assert.equal(
    (await call(alice, "/workspace", "PUT", { name: "Initech" }, initech))
      .status,
    200,
  );
  await mkdir("test-results/enterprise", { recursive: true });
  await writeFile(
    "test-results/enterprise/workspaces.json",
    JSON.stringify(
      {
        command:
          "DATABASE_URL=<disposable PostgreSQL> node test/enterprise-workspaces-http.ts",
        expected:
          "Workspace isolation, invitation consent, ownership transfer, and revocation hold",
        results: receipt,
      },
      null,
      2,
    ),
  );
  console.log("Workspace HTTP journey passed.");
} finally {
  // These owners are generated only by this disposable journey.
  await pool.query("DELETE FROM lux_records WHERE owner=ANY($1::text[])", [
    [
      `clerk:${alice}`,
      `clerk:${bob}`,
      `clerk:${outsider}`,
      ...receipt
        .filter(
          (r): r is { workspace: string } =>
            typeof r === "object" &&
            r !== null &&
            "workspace" in r &&
            typeof r.workspace === "string",
        )
        .map((r) => r.workspace),
    ],
  ]);
  await pool.end();
  const { database } = await import("../src/postgres.ts");
  await database().end();
}
