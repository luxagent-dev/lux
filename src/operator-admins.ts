import type { ApprovalFact } from "./action-approval-policy.ts";
import type { CustomerAccess } from "./customer-access.ts";
import { ensure } from "./domain.ts";
import { identityKind, personId, personOwner } from "./identity.ts";
import {
  changeOperatorRole,
  checkRoleChange,
  listOperators,
  requireOperator,
  type RoleChange,
} from "./operator-access.ts";
import {
  operatorChangeSchema,
  operatorMatchSchema,
  operatorRemovalSchema,
  operatorRoleLabels,
} from "./operator-inputs.ts";
import { log } from "./operational-logs.ts";
import { admitOperationalUsage } from "./operator-logs.ts";
import { requireOperatorRead } from "./operator-runs.ts";
import type { PostgresStore } from "./postgres.ts";
import { jsonBody } from "./request-body.ts";

const directory = () => import("./clerk-identity.ts");
export const knownEmails = async (userIds: string[]) => {
  if (identityKind() !== "clerk") return new Map<string, string | undefined>();
  try {
    return await (await directory()).accountEmails(userIds);
  } catch (error) {
    // Someone must still be removable while the sign-in service is down.
    log.error("Admin emails could not be read", error);
    return new Map<string, string | undefined>();
  }
};

export async function readOperators(store: PostgresStore) {
  const role = await requireOperator(store, "read");
  ensure(
    identityKind() === "clerk",
    "On a self-hosted server, the server owner is the only admin.",
    404,
  );
  const operators = await listOperators(store);
  const people = [
    ...new Set(
      operators.flatMap(({ owner, addedBy }) =>
        [owner, addedBy].flatMap((value) => (value && personId(value)) || []),
      ),
    ),
  ];
  const emails = await knownEmails(people);
  const person = (owner: string) => {
    const userId = personId(owner)!;
    return { userId, email: emails.get(userId) ?? null };
  };
  return {
    you: { userId: personId(store.owner)!, role },
    admins: operators.map(({ owner, role: held, addedBy, addedAt }) => ({
      ...person(owner),
      role: held,
      addedBy: addedBy ? person(addedBy) : null,
      addedAt,
    })),
  };
}
export type Operators = Awaited<ReturnType<typeof readOperators>>;

// Checks a change without making it, and names who it affects. An added person
// is matched by a verified email, and the account must still be the one shown.
async function prepareChange(
  store: PostgresStore,
  userId: string,
  raw: unknown,
  removal: boolean,
) {
  await requireOperator(store, "edit");
  const input = removal
    ? { ...operatorRemovalSchema.parse(raw), role: null, transfer: false }
    : operatorChangeSchema.parse(raw);
  const change: RoleChange & { reason: string } = {
    target: personOwner(userId, "clerk"),
    role: input.role,
    transfer: input.transfer,
    reason: input.reason,
  };
  const previous = await checkRoleChange(store, store.owner, change);
  ensure(previous || !removal, "This person doesn't have admin access.", 404);
  const email = "email" in input ? input.email : undefined;
  if (previous && !email) return { change, previous };
  ensure(email, "Enter the person's email.");
  const account = await (await directory()).accountWithEmail(email);
  ensure(
    account.userId === userId,
    "This email belongs to a different account now. Find the account again.",
    409,
  );
  return { change, previous, account };
}

// What the owner of the agent reads before approving its request.
export async function operatorChangeFacts(
  store: PostgresStore,
  userId: string,
  raw: unknown,
  removal: boolean,
): Promise<ApprovalFact[]> {
  const { change, previous, account } = await prepareChange(
    store,
    userId,
    raw,
    removal,
  );
  const email =
    account?.email ?? (await knownEmails([userId])).get(userId) ?? undefined;
  return [
    ...(email ? [{ label: "Email", value: email }] : []),
    ...(account?.name ? [{ label: "Name", value: account.name }] : []),
    { label: "Account", value: userId },
    {
      label: "Role now",
      value: previous ? operatorRoleLabels[previous] : "None",
    },
    {
      label: "New role",
      value: change.role ? operatorRoleLabels[change.role] : "None",
    },
    ...(change.transfer
      ? [{ label: "Your new role", value: operatorRoleLabels.admin }]
      : []),
    { label: "Reason", value: change.reason },
  ];
}

// Each person has their own limit, so nobody's log reads or lookups can keep
// someone else from removing a person or raising a limit.
export async function admitOperator(
  store: PostgresStore,
  access?: CustomerAccess,
) {
  await requireOperatorRead(store, access);
  await admitOperationalUsage(
    store,
    `operator-admins:${store.owner}`,
    1,
    60,
    2000,
    "Too many requests. Try again in a minute.",
  );
}

export async function operatorAdminsAPI(
  request: Request,
  store: PostgresStore,
  path: string,
  access?: CustomerAccess,
) {
  if (!/^\/api\/operator\/admins(?:\/|$)/.test(path)) return;
  const send = (data: unknown) =>
    Response.json(data, { headers: { "Cache-Control": "no-store" } });
  if (path === "/api/operator/admins" && request.method === "GET") {
    await admitOperator(store, access);
    return send(await readOperators(store));
  }
  if (path === "/api/operator/admins/match" && request.method === "POST") {
    await requireOperator(store, "edit");
    ensure(
      identityKind() === "clerk",
      "On a self-hosted server, the server owner is the only admin.",
      404,
    );
    await admitOperator(store, access);
    const { email } = operatorMatchSchema.parse(await jsonBody(request));
    return send(await (await directory()).accountWithEmail(email));
  }
  const userId = path.match(
    /^\/api\/operator\/admins\/(user_[A-Za-z0-9_-]+)$/,
  )?.[1];
  ensure(userId, "Not found.", 404);
  ensure(
    request.method === "PUT" || request.method === "DELETE",
    "Method not allowed.",
    405,
  );
  await requireOperator(store, "edit");
  const { change } = await prepareChange(
    store,
    userId,
    await jsonBody(request),
    request.method === "DELETE",
  );
  await changeOperatorRole(store, store.owner, change);
  log.info("Admin access changed", {
    actor: store.owner,
    target: change.target,
    role: change.role ?? "none",
  });
  return send(
    change.role ? { userId, role: change.role } : { userId, removed: true },
  );
}
