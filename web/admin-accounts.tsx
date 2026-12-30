"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { Input } from "@cloudflare/kumo/components/input";
import { Table } from "@cloudflare/kumo/components/table";
import type { AccountDirectory } from "../src/operator-accounts.ts";
import { moneyText } from "../src/pricing.ts";
import { AdminDialog, adminRequest, type AdminRequest } from "./admin-form.tsx";
import { MoreIcon } from "./icons.tsx";
import { ControlTooltip, LocalDate } from "./ui.tsx";

type Account = AccountDirectory["accounts"][number];
type Company = Account & { company: NonNullable<Account["company"]> };
type Task =
  | { kind: "limits"; account: Account }
  | { kind: "signIn" | "billing"; account: Company };

const isCompany = (account: Account): account is Company => !!account.company;

// What each account used this month, and the changes only Lux can make for it.
export default function AdminAccounts({
  owner,
  csrf,
  canChange,
  accounts,
  limitReached,
}: AccountDirectory & { owner: string; csrf: string; canChange: boolean }) {
  const router = useRouter();
  const [search, setSearch] = useState("");
  const [task, setTask] = useState<Task>();
  const wanted = search.trim().toLowerCase();
  const shown = accounts.filter(({ name, owner: id }) =>
    `${name} ${id}`.toLowerCase().includes(wanted),
  );
  const dialog = {
    request: adminRequest(owner, csrf),
    saved: () => router.refresh(),
    close: () => setTask(undefined),
  };
  return (
    <main className="admin-main admin-people">
      <div className="admin-heading">
        <h1>Accounts</h1>
      </div>
      <Input
        label="Find an account"
        placeholder="Email, company or account ID"
        type="search"
        autoComplete="off"
        value={search}
        onValueChange={setSearch}
      />
      {limitReached ? (
        <p className="admin-people-intro">
          Showing the {accounts.length} accounts that used Lux last.
        </p>
      ) : null}
      {shown.length ? (
        <Table>
          <Table.Header>
            <Table.Row>
              <Table.Head>Account</Table.Head>
              <Table.Head>Spending this month</Table.Head>
              <Table.Head>Runs</Table.Head>
              <Table.Head>Last active</Table.Head>
              <Table.Head aria-label="Actions" />
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {shown.map((account) => (
              <Table.Row key={account.owner}>
                <Table.Cell>
                  {account.name}
                  {isCompany(account) ? (
                    <p className="admin-people-intro">Company</p>
                  ) : null}
                </Table.Cell>
                <Table.Cell data-label="Spending this month">
                  {moneyText(account.limits.usedCents)} of{" "}
                  {moneyText(account.limits.monthlyCents)}
                </Table.Cell>
                <Table.Cell data-label="Runs">
                  {account.limits.concurrentRuns} at once
                </Table.Cell>
                <Table.Cell data-label="Last active">
                  {account.lastActiveAt ? (
                    <LocalDate value={account.lastActiveAt} />
                  ) : (
                    "Never"
                  )}
                </Table.Cell>
                <Table.Cell>
                  {canChange ? (
                    <div className="admin-people-actions">
                      {isCompany(account) ? (
                        <DropdownMenu>
                          <ControlTooltip label="Company actions" portal>
                            <DropdownMenu.Trigger
                              render={
                                <Button
                                  variant="ghost"
                                  shape="square"
                                  icon={<MoreIcon />}
                                  aria-label={`Actions for ${account.name}`}
                                />
                              }
                            />
                          </ControlTooltip>
                          <DropdownMenu.Content align="end">
                            <DropdownMenu.Item
                              onClick={() =>
                                setTask({ kind: "limits", account })
                              }
                            >
                              Change limits
                            </DropdownMenu.Item>
                            <DropdownMenu.Item
                              onClick={() =>
                                setTask({ kind: "signIn", account })
                              }
                            >
                              Company sign-in
                            </DropdownMenu.Item>
                            <DropdownMenu.Item
                              onClick={() =>
                                setTask({ kind: "billing", account })
                              }
                            >
                              Billing customer
                            </DropdownMenu.Item>
                          </DropdownMenu.Content>
                        </DropdownMenu>
                      ) : account.userId ? (
                        <Button
                          variant="secondary"
                          aria-label={`Change limits for ${account.name}`}
                          onClick={() => setTask({ kind: "limits", account })}
                        >
                          Change limits
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      ) : (
        <p role="status">
          {wanted
            ? "No account matches. People who only signed up aren't listed."
            : "Nobody has used Lux yet."}
        </p>
      )}
      {task?.kind === "limits" ? (
        <LimitsDialog account={task.account} {...dialog} />
      ) : null}
      {task?.kind === "signIn" ? (
        <SignInDialog account={task.account} {...dialog} />
      ) : null}
      {task?.kind === "billing" ? (
        <BillingDialog account={task.account} {...dialog} />
      ) : null}
    </main>
  );
}

type DialogProps<T> = {
  account: T;
  request: AdminRequest;
  saved: () => void;
  close: () => void;
};

function LimitsDialog({
  account,
  request,
  saved,
  close,
}: DialogProps<Account>) {
  const { limits } = account;
  const [dollars, setDollars] = useState(
    String(limits.allowedMonthlyCents / 100),
  );
  const [runs, setRuns] = useState(String(limits.allowedConcurrentRuns));
  const [apply, setApply] = useState(true);
  return (
    <AdminDialog
      title="Change limits"
      description={account.name}
      submitLabel="Change limits"
      close={close}
      save={async (reason) => {
        await request(
          isCompany(account)
            ? "/api/operator/workspace-allowance"
            : `/api/operator/accounts/${account.userId}/allowance`,
          "PUT",
          {
            ...(isCompany(account) ? { workspace: account.owner } : {}),
            monthlyCents: Math.round(Number(dollars) * 100),
            concurrentRuns: Number(runs),
            applyToUserLimits: apply,
            reason,
          },
        );
        saved();
      }}
    >
      <Input
        label="Most they can spend each month (USD)"
        type="number"
        min={0.01}
        max={1000000}
        step="0.01"
        required
        value={dollars}
        onValueChange={setDollars}
      />
      <Input
        label="Most runs at once"
        type="number"
        min={1}
        max={20}
        step="1"
        required
        value={runs}
        onValueChange={setRuns}
      />
      <Checkbox
        label="Also change the limits they set themselves"
        checked={apply}
        onCheckedChange={(checked) => setApply(checked)}
      />
      {apply ? null : (
        <p className="admin-people-intro">
          {`Their own limits stay at ${moneyText(limits.monthlyCents)} a month and ${limits.concurrentRuns} at once, unless these are lower. They can raise them in their settings.`}
        </p>
      )}
    </AdminDialog>
  );
}

function SignInDialog({
  account,
  request,
  saved,
  close,
}: DialogProps<Company>) {
  const [organizationId, setOrganizationId] = useState("");
  const [connectionId, setConnectionId] = useState("");
  const { signIn } = account.company;
  const workspace = account.owner;
  // Connecting again is refused while the company requires it.
  if (signIn === "required")
    return (
      <AdminDialog
        title="Stop requiring company sign-in"
        description={`${account.name} can sign in to Lux without its identity provider until an administrator requires it again. This also turns off directory sync.`}
        submitLabel="Stop requiring it"
        destructive
        minReason={10}
        close={close}
        save={async (reason) => {
          await request("/api/operator/workspace-sso/recover", "POST", {
            workspace,
            reason,
          });
          saved();
        }}
      />
    );
  return (
    <AdminDialog
      title={
        signIn === "connected"
          ? "Replace company sign-in"
          : "Connect company sign-in"
      }
      description={`Set up and test the connection in Clerk first. An administrator at ${account.name} then chooses when to require it.`}
      submitLabel="Connect"
      minReason={10}
      close={close}
      save={async (reason) => {
        await request("/api/operator/workspace-sso", "PUT", {
          workspace,
          organizationId: organizationId.trim(),
          connectionId: connectionId.trim(),
          reason,
        });
        saved();
      }}
    >
      <Input
        label="Clerk organization ID"
        placeholder="org_"
        pattern="\s*org_[A-Za-z0-9_\-]+\s*"
        autoComplete="off"
        required
        value={organizationId}
        onValueChange={setOrganizationId}
      />
      <Input
        label="Clerk enterprise connection ID"
        placeholder="ent_"
        pattern="\s*ent_[A-Za-z0-9_\-]+\s*"
        autoComplete="off"
        required
        value={connectionId}
        onValueChange={setConnectionId}
      />
    </AdminDialog>
  );
}

function BillingDialog({
  account,
  request,
  saved,
  close,
}: DialogProps<Company>) {
  const current = account.company.stripeCustomerId;
  const [customerId, setCustomerId] = useState(current ?? "");
  const next = customerId.trim() || null;
  return (
    <AdminDialog
      title="Billing customer"
      description={`${account.name} sees this Stripe customer's invoices in Lux.`}
      submitLabel={current && !next ? "Disconnect" : "Save"}
      destructive={!!current && !next}
      maxReason={500}
      close={close}
      save={async (reason) => {
        await request("/api/operator/workspace-billing", "PUT", {
          workspace: account.owner,
          customerId: next,
          reason,
        });
        saved();
      }}
    >
      <Input
        label="Stripe customer ID"
        description={current ? "Leave blank to disconnect it." : undefined}
        placeholder="cus_"
        pattern="\s*cus_[A-Za-z0-9]+\s*"
        autoComplete="off"
        required={!current}
        value={customerId}
        onValueChange={setCustomerId}
      />
    </AdminDialog>
  );
}
