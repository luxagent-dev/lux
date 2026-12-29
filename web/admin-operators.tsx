"use client";

import { useState, type FormEvent } from "react";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "@cloudflare/kumo/components/input";
import { Radio } from "@cloudflare/kumo/components/radio";
import { Select } from "@cloudflare/kumo/components/select";
import { Table } from "@cloudflare/kumo/components/table";
import type { Operators } from "../src/operator-admins.ts";
import {
  operatorRoleLabels,
  operatorRoles,
  type OperatorRole,
} from "../src/operator-inputs.ts";
import { DialogFrame, LocalDate } from "./ui.tsx";

type Person = Operators["admins"][number];
type Match = { userId: string; email: string; name: string | null };
type Task =
  | { kind: "add" }
  | { kind: "role"; person: Person }
  | { kind: "remove"; person: Person }
  | { kind: "transfer" };

const roleDescriptions: Record<OperatorRole, string> = {
  owner: "Can do everything",
  admin: "Can do everything except change owners",
  viewer: "Can see everything but change nothing",
};
const personName = (person: { userId: string; email: string | null }) =>
  person.email || person.userId;

// Who can open /admin on hosted Lux, and what each person may do there.
export default function AdminOperators({
  owner,
  csrf,
  operators,
}: {
  owner: string;
  csrf: string;
  operators: Operators;
}) {
  const [{ you, admins }, setOperators] = useState(operators);
  const [task, setTask] = useState<Task>();

  const request = async <T,>(
    path: string,
    method = "GET",
    body?: unknown,
  ): Promise<T> => {
    const init: RequestInit = {
      method,
      headers: {
        "content-type": "application/json",
        "x-lux-csrf": csrf,
        // Admin access belongs to the person, whichever workspace is open.
        "x-lux-workspace": owner,
      },
      signal: AbortSignal.timeout(20000),
    };
    if (body) init.body = JSON.stringify(body);
    const response = await fetch(path, init);
    const result = await response.json().catch(() => ({}));
    if (!response.ok)
      throw new Error(result.error || "That didn't work. Try again.");
    return result;
  };
  const refresh = () =>
    request<Operators>("/api/operator/admins").then(setOperators, () =>
      // The person may have just given up their own access.
      location.reload(),
    );

  const owners = admins.filter((person) => person.role === "owner").length;
  const actions = (person: Person) => {
    if (you.role === "viewer") return null;
    if (person.role === "owner" && you.role !== "owner") return null;
    if (person.role === "owner" && owners === 1)
      return admins.length > 1 ? (
        <Button
          variant="secondary"
          onClick={() => setTask({ kind: "transfer" })}
        >
          Transfer ownership
        </Button>
      ) : null;
    return (
      <>
        <Button
          variant="secondary"
          aria-label={`Change role for ${personName(person)}`}
          onClick={() => setTask({ kind: "role", person })}
        >
          Change role
        </Button>
        <Button
          variant="secondary-destructive"
          aria-label={`Remove ${personName(person)}`}
          onClick={() => setTask({ kind: "remove", person })}
        >
          Remove
        </Button>
      </>
    );
  };

  return (
    <main className="admin-main admin-people">
      <div className="admin-heading">
        <h1>Admins</h1>
        {you.role === "viewer" ? null : (
          <Button
            className="primary-action"
            onClick={() => setTask({ kind: "add" })}
          >
            Add person
          </Button>
        )}
      </div>
      <Table>
        <Table.Header>
          <Table.Row>
            <Table.Head>Email</Table.Head>
            <Table.Head>Role</Table.Head>
            <Table.Head>Added</Table.Head>
            <Table.Head aria-label="Actions" />
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {admins.map((person) => (
            <Table.Row key={person.userId}>
              <Table.Cell>
                {personName(person)}
                {person.userId === you.userId ? " (you)" : null}
              </Table.Cell>
              <Table.Cell>{operatorRoleLabels[person.role]}</Table.Cell>
              <Table.Cell className="admin-people-sign-in">
                {person.addedAt && person.addedBy ? (
                  <>
                    <LocalDate value={person.addedAt} /> by{" "}
                    {personName(person.addedBy)}
                  </>
                ) : (
                  "In server settings"
                )}
              </Table.Cell>
              <Table.Cell>
                <div className="admin-people-actions">{actions(person)}</div>
              </Table.Cell>
            </Table.Row>
          ))}
        </Table.Body>
      </Table>
      {task ? (
        <OperatorDialog
          task={task}
          you={you}
          admins={admins}
          request={request}
          close={() => setTask(undefined)}
          saved={() => {
            setTask(undefined);
            void refresh();
          }}
        />
      ) : null}
    </main>
  );
}

const titles: Record<Task["kind"], string> = {
  add: "Add person",
  role: "Change role",
  remove: "Remove from admin",
  transfer: "Transfer ownership",
};
const submitLabels: Record<Task["kind"], string> = {
  add: "Add",
  role: "Change role",
  remove: "Remove",
  transfer: "Transfer",
};

function description(task: Task) {
  if (task.kind === "role") return personName(task.person);
  if (task.kind === "remove")
    return `${personName(task.person)} loses admin access now. Their API tokens and agent connections that can read platform logs stop working.`;
  if (task.kind === "transfer") return "You become an admin.";
  return undefined;
}

function OperatorDialog({
  task,
  you,
  admins,
  request,
  close,
  saved,
}: {
  task: Task;
  you: Operators["you"];
  admins: Person[];
  request: <T>(path: string, method?: string, body?: unknown) => Promise<T>;
  close: () => void;
  saved: () => void;
}) {
  const others = admins.filter((person) => person.userId !== you.userId);
  const [email, setEmail] = useState("");
  const [match, setMatch] = useState<Match>();
  const [role, setRole] = useState<OperatorRole>(
    task.kind === "role" ? task.person.role : "viewer",
  );
  const [heir, setHeir] = useState(others[0]?.userId ?? "");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const finding = task.kind === "add" && !match;

  const save = () => {
    if (task.kind === "remove")
      return request(`/api/operator/admins/${task.person.userId}`, "DELETE", {
        reason,
      });
    if (task.kind === "transfer")
      return request(`/api/operator/admins/${heir}`, "PUT", {
        role: "owner",
        transfer: true,
        reason,
      });
    if (task.kind === "role")
      return request(`/api/operator/admins/${task.person.userId}`, "PUT", {
        role,
        reason,
      });
    return request(`/api/operator/admins/${match!.userId}`, "PUT", {
      role,
      reason,
      email: match!.email,
    });
  };
  const find = async () => {
    const found = await request<Match>("/api/operator/admins/match", "POST", {
      email,
    });
    const current = admins.find((person) => person.userId === found.userId);
    if (current)
      throw new Error(
        `This person already has the ${operatorRoleLabels[current.role].toLowerCase()} role.`,
      );
    setMatch(found);
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      if (finding) await find();
      else {
        await save();
        return saved();
      }
    } catch (cause) {
      setError(
        cause instanceof Error && cause.name === "Error"
          ? cause.message
          : "Lux didn't answer. Try again.",
      );
    }
    setBusy(false);
  };

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
      disablePointerDismissal={busy}
    >
      <DialogFrame
        id="operator-dialog"
        title={titles[task.kind]}
        description={description(task)}
        onClose={close}
        closeDisabled={busy}
        footer={
          <>
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => (match ? setMatch(undefined) : close())}
            >
              {match ? "Back" : "Cancel"}
            </Button>
            <Button
              type="submit"
              form="operator-form"
              variant={
                task.kind === "remove" ? "secondary-destructive" : "secondary"
              }
              className={task.kind === "remove" ? undefined : "primary-action"}
              disabled={busy}
            >
              {finding ? "Find account" : submitLabels[task.kind]}
            </Button>
          </>
        }
      >
        <form id="operator-form" onSubmit={(event) => void submit(event)}>
          {/* Always here, so a screen reader announces a new message. */}
          <div role="alert">
            {error ? <Banner variant="error" title={error} /> : null}
          </div>
          {finding ? (
            <Input
              label="Email"
              type="email"
              autoComplete="off"
              required
              value={email}
              disabled={busy}
              onValueChange={setEmail}
            />
          ) : null}
          {match ? (
            <dl className="approval-facts">
              {match.name ? (
                <div>
                  <dt>Name</dt>
                  <dd>{match.name}</dd>
                </div>
              ) : null}
              <div>
                <dt>Email</dt>
                <dd>{match.email}</dd>
              </div>
              <div>
                <dt>Account</dt>
                <dd>{match.userId}</dd>
              </div>
            </dl>
          ) : null}
          {match || task.kind === "role" ? (
            <Radio.Group
              legend="Role"
              appearance="card"
              controlPosition="start"
              value={role}
              onValueChange={setRole}
              disabled={busy}
            >
              {operatorRoles
                .filter((value) => value !== "owner" || you.role === "owner")
                .map((value) => (
                  <Radio.Item
                    key={value}
                    value={value}
                    label={operatorRoleLabels[value]}
                    description={roleDescriptions[value]}
                  />
                ))}
            </Radio.Group>
          ) : null}
          {task.kind === "transfer" ? (
            <Select
              label="New owner"
              value={heir}
              disabled={busy}
              onValueChange={(value) => setHeir(String(value))}
              items={Object.fromEntries(
                others.map((person) => [person.userId, personName(person)]),
              )}
            >
              {others.map((person) => (
                <Select.Option key={person.userId} value={person.userId}>
                  {personName(person)}
                </Select.Option>
              ))}
            </Select>
          ) : null}
          {finding ? null : (
            <Input
              label="Reason"
              autoComplete="off"
              required
              maxLength={1000}
              value={reason}
              disabled={busy}
              onValueChange={setReason}
            />
          )}
        </form>
      </DialogFrame>
    </Dialog.Root>
  );
}
