"use client";

import { Detail, Timestamp } from "./admin-detail.tsx";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Button } from "./arc/button.tsx";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { Menu as DropdownMenu } from "./arc/menu.tsx";
import { AdminTabs, AdminValue } from "./admin-tabs.tsx";
import { SearchField } from "./arc/field.tsx";
import { Input } from "@cloudflare/kumo/components/input";

import type { AccountDirectory } from "../src/operator-accounts.ts";
import { moneyText } from "../src/pricing.ts";
import { AdminDialog, adminRequest, type AdminRequest } from "./admin-form.tsx";
import { DownIcon } from "./icons.tsx";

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
  const [kind, setKind] = useState<"all" | "company" | "personal">("all");
  const filterKey = "lux.admin.accountKind";
  useEffect(() => {
    try {
      const saved = sessionStorage.getItem(filterKey);
      if (saved === "company" || saved === "personal") setKind(saved);
    } catch {
      /* Storage may be disabled. */
    }
  }, []);
  const [now, setNow] = useState<number>();
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 60000);
    return () => clearInterval(timer);
  }, []);
  const router = useRouter();
  const [search, setSearch] = useState("");
  const [task, setTask] = useState<Task>();
  const wanted = search.trim().toLowerCase();
  const matches = accounts.filter(({ name, owner: id }) =>
    `${name} ${id}`.toLowerCase().includes(wanted),
  );
  const companies = matches.filter(isCompany);
  const personal = matches.filter((account) => !isCompany(account));
  const shown =
    kind === "company" ? companies : kind === "personal" ? personal : matches;
  const dialog = {
    request: adminRequest(owner, csrf),
    saved: () => router.refresh(),
    close: () => setTask(undefined),
  };
  return (
    <main className="admin-main admin-directory">
      <div className="admin-heading">
        <h1>Accounts</h1>
      </div>
      <div className="admin-bar">
        <SearchField
          label="Find an account"
          placeholder="Email, company or account ID"
          value={search}
          onValueChange={setSearch}
        />
        <AdminTabs
          label="Account type"
          value={kind}
          options={
            [
              [
                "all",
                <>
                  All <AdminValue>{matches.length}</AdminValue>
                </>,
              ],
              [
                "company",
                <>
                  Companies <AdminValue>{companies.length}</AdminValue>
                </>,
              ],
              [
                "personal",
                <>
                  Personal <AdminValue>{personal.length}</AdminValue>
                </>,
              ],
            ] as const
          }
          onChange={(next) => {
            setKind(next);
            try {
              sessionStorage.setItem(filterKey, next);
            } catch {
              /* The filter still works for this visit. */
            }
          }}
        />
      </div>
      {limitReached ? (
        <p>Showing the {accounts.length} most recently active accounts.</p>
      ) : null}
      {shown.length ? (
        <div className="admin-list" role="table" aria-label="Accounts">
          <div className="account-row admin-labels" role="row">
            {[
              "Account",
              "Spending this month",
              "Runs at once",
              "Last active",
              "",
            ].map((label) => (
              <span key={label} role="columnheader">
                {label}
              </span>
            ))}
          </div>
          {shown.map((account) => {
            const { usedCents, monthlyCents, concurrentRuns } = account.limits;
            const spent = moneyText(usedCents);
            const limit = moneyText(monthlyCents);
            const mins =
              account.lastActiveAt && now
                ? Math.max(
                    0,
                    Math.floor(
                      (now - Date.parse(account.lastActiveAt)) / 60000,
                    ),
                  )
                : 0;
            return (
              <div className="account-row" role="row" key={account.owner}>
                <div className="account-identity" role="cell">
                  <span aria-hidden="true">
                    {account.name
                      .split(/[@ ._-]/)
                      .filter(Boolean)
                      .slice(0, 2)
                      .map((word) => word.charAt(0).toUpperCase())
                      .join("")}
                  </span>
                  <div>
                    <b title={account.name}>{account.name}</b>
                    <small>{account.company ? "Company" : "Personal"}</small>
                  </div>
                </div>
                <div className="account-spend" role="cell">
                  <Detail
                    className="account-budget"
                    label={`${account.name} spending, ${spent} of ${limit}`}
                    info={
                      <Budget used={usedCents} limit={monthlyCents} now={now} />
                    }
                  >
                    {spent} <span>of {limit}</span>
                    <span className="account-track">
                      <span
                        style={{
                          width:
                            (monthlyCents
                              ? Math.min(100, (100 * usedCents) / monthlyCents)
                              : 0) + "%",
                        }}
                      />
                    </span>
                  </Detail>
                </div>
                <span role="cell" className="account-runs">
                  {concurrentRuns}
                  <span> at once</span>
                </span>
                <span role="cell" className="account-time">
                  {account.lastActiveAt ? (
                    <Timestamp at={account.lastActiveAt}>
                      {!now
                        ? "–"
                        : mins < 1
                          ? "Just now"
                          : mins < 60
                            ? mins + "m ago"
                            : mins < 1440
                              ? Math.floor(mins / 60) + "h ago"
                              : Math.floor(mins / 1440) + "d ago"}
                    </Timestamp>
                  ) : (
                    "Never"
                  )}
                </span>
                <div role="cell" className="directory-action">
                  {canChange ? (
                    isCompany(account) ? (
                      <DropdownMenu>
                        <DropdownMenu.Trigger
                          render={
                            <Button
                              size="sm"
                              aria-label={`Actions for ${account.name}`}
                            >
                              Actions <DownIcon />
                            </Button>
                          }
                        />

                        <DropdownMenu.Content align="end">
                          <DropdownMenu.Item
                            onClick={() => setTask({ kind: "limits", account })}
                          >
                            Change limits
                          </DropdownMenu.Item>
                          <DropdownMenu.Item
                            onClick={() => setTask({ kind: "signIn", account })}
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
                        size="sm"
                        aria-label={`Change limits for ${account.name}`}
                        onClick={() => setTask({ kind: "limits", account })}
                      >
                        Change limits
                      </Button>
                    ) : null
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <p role="status">
          {wanted || kind !== "all"
            ? "No account matches."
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

function Budget({
  used,
  limit,
  now,
}: {
  used: number;
  limit: number;
  now?: number;
}) {
  const date = new Date(now ?? Date.now()),
    year = date.getUTCFullYear(),
    month = date.getUTCMonth();
  const start = Date.UTC(year, month, 1),
    end = Date.UTC(year, month + 1, 1);
  const elapsed = date.getTime() - start;
  const daily = elapsed > 0 ? (used * 86400000) / elapsed : null;
  return (
    <>
      <strong>{moneyText(Math.max(0, limit - used))} remaining</strong>
      {daily !== null && (
        <>
          <div>Estimated daily spend · {moneyText(daily)}</div>
          <div>
            Estimated month total ·{" "}
            {moneyText((daily * (end - start)) / 86400000)}
          </div>
        </>
      )}
      <div>Based on this month’s usage and active holds.</div>
    </>
  );
}
