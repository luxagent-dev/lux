import { isAccountDeleted } from "./account-status.ts";
import { ensure } from "./domain.ts";
import { identityKind, personId } from "./identity.ts";
import { log } from "./operational-logs.ts";
import type { OperatorRole } from "./operator-inputs.ts";
import { PostgresStore } from "./postgres.ts";

type Database = Pick<PostgresStore, "owner" | "query">;

// Everyone in the setting starts as an owner. From then on the roles saved in
// the database decide, so a change needs no release.
const firstOwners = () => [
  ...new Set(
    (process.env.LUX_OPERATOR_USER_IDS || "")
      .split(",")
      .map((id) => `clerk:${id.trim()}`)
      .filter((owner) => personId(owner, "clerk")),
  ),
];

async function savedRole(
  store: Database,
  owner: string,
): Promise<OperatorRole | null> {
  const { rows } = await store.query(
    "SELECT role FROM lux_operators WHERE owner=$1",
    [owner],
  );
  if (rows[0]) return rows[0].role;
  return firstOwners().includes(owner) ? "owner" : null;
}

// What a person may do as an operator: read server health, logs and accounts,
// and unless they are a viewer, change them. Read on every request, so a change
// applies at once. A failed lookup gives no access. On a self-hosted server the
// owner from its settings runs the server, so they are its only operator.
export async function operatorRole(
  store: Database,
  owner = store.owner,
): Promise<OperatorRole | null> {
  const id = personId(owner);
  if (!id) return null;
  if (identityKind() === "local") return id === "owner" ? "owner" : null;
  try {
    return await savedRole(store, owner);
  } catch (error) {
    log.error("Operator access could not be checked", error);
    return null;
  }
}

export const isOperator = async (store: Database, owner?: string) =>
  (await operatorRole(store, owner)) !== null;

export async function requireOperator(
  store: Database,
  access: "read" | "edit",
  owner?: string,
) {
  const role = await operatorRole(store, owner);
  ensure(role, "Operator access is required.", 403);
  ensure(
    access === "read" || role !== "viewer",
    "Viewers can't make changes.",
    403,
  );
  return role;
}

export async function listOperators(store: Database) {
  const { rows } = await store.query(
    "SELECT owner,role,added_by,added_at FROM lux_operators ORDER BY added_at,owner",
  );
  const saved = new Set(rows.map((row) => row.owner));
  return [
    ...firstOwners()
      .filter((owner) => !saved.has(owner))
      .map((owner) => ({
        owner,
        role: "owner" as OperatorRole,
        addedBy: null,
        addedAt: null,
      })),
    ...rows
      .filter((row) => row.role)
      .map((row) => ({
        owner: row.owner as string,
        role: row.role as OperatorRole,
        addedBy: row.added_by as string | null,
        addedAt: row.added_by ? (row.added_at as Date).toISOString() : null,
      })),
  ];
}

export type RoleChange = {
  target: string;
  // Null removes the person.
  role: OperatorRole | null;
  transfer?: boolean;
};

// | change                     | owner                  | admin | viewer |
// | add or change admin/viewer | yes                    | yes   | no     |
// | make someone an owner      | yes                    | no    | no     |
// | change or remove an owner  | if another owner stays | no    | no     |
export async function checkRoleChange(
  store: Database,
  actor: string,
  { target, role, transfer }: RoleChange,
) {
  ensure(
    identityKind() === "clerk",
    "On a self-hosted server, the server owner is the only admin.",
    404,
  );
  const actorRole = await requireOperator(store, "edit", actor);
  const previous = await savedRole(store, target);
  if (actorRole !== "owner") {
    ensure(previous !== "owner", "Only an owner can change an owner.", 403);
    ensure(role !== "owner", "Only an owner can make someone an owner.", 403);
  }
  if (transfer)
    ensure(target !== actor, "Choose someone else to be the owner.", 409);
  if (previous === "owner" && role !== "owner") {
    const operators = await listOperators(store);
    ensure(
      operators.some((item) => item.role === "owner" && item.owner !== target),
      "Transfer ownership first. Lux needs at least one owner.",
      409,
    );
  }
  return previous;
}

async function saveRole(
  store: PostgresStore,
  actor: string,
  target: string,
  previous: OperatorRole | null,
  role: OperatorRole | null,
  reason: string,
) {
  // Someone added again starts over; someone from the setting was not added.
  await store.query(
    `INSERT INTO lux_operators(owner,role,added_by) VALUES($1,$2,$3)
     ON CONFLICT(owner) DO UPDATE SET role=$2,
       added_by=CASE WHEN lux_operators.role IS NULL THEN $3 ELSE lux_operators.added_by END,
       added_at=CASE WHEN lux_operators.role IS NULL THEN now() ELSE lux_operators.added_at END`,
    [target, role, previous ? null : actor],
  );
  await store.query(
    `INSERT INTO lux_operator_audit(owner,actor,reason,previous_role,new_role)
     VALUES($1,$2,$3,$4,$5)`,
    [target, actor, reason, previous, role],
  );
  if (role) return;
  // Wait for a token this person is making now, then end every one that can
  // read platform data, so adding them back later does not revive it.
  await store.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
    target,
  ]);
  for (const table of ["lux_customer_tokens", "lux_agent_connections"])
    await store.query(
      `UPDATE ${table} SET revoked_at=now()
       WHERE owner=$1 AND revoked_at IS NULL AND 'observe'=ANY(scopes)`,
      [target],
    );
}

// Every change waits for the one before it, so two owners can't both leave.
const roster = (store: PostgresStore) =>
  new PostgresStore("__operators__", store.pool);

export async function changeOperatorRole(
  store: PostgresStore,
  actor: string,
  change: RoleChange & { reason: string },
) {
  const { target, role, reason, transfer } = change;
  const operators = roster(store);
  await operators.transaction(async () => {
    const previous = await checkRoleChange(operators, actor, change);
    ensure(role || previous, "This person doesn't have admin access.", 404);
    ensure(
      !role || !(await isAccountDeleted(operators, target)),
      "Account is deleted.",
      409,
    );
    if (previous !== role)
      await saveRole(operators, actor, target, previous, role, reason);
    if (transfer)
      await saveRole(operators, actor, actor, "owner", "admin", reason);
  });
}

// The sign-in service already deleted this person, so nothing can refuse it.
export async function endDeletedOperator(store: PostgresStore) {
  if (!personId(store.owner)) return;
  const operators = roster(store);
  await operators.transaction(async () => {
    const previous = await savedRole(operators, store.owner);
    if (previous)
      await saveRole(
        operators,
        store.owner,
        store.owner,
        previous,
        null,
        "Account deleted",
      );
  });
}
