"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Table } from "@cloudflare/kumo/components/table";
import type { PlatformLimitsView } from "../src/operator-limits.ts";
import {
  platformLimitBounds,
  platformLimitNames,
  type PlatformLimit,
} from "../src/platform-limit-inputs.ts";
import { moneyText } from "../src/pricing.ts";
import { AdminDialog, adminRequest, type AdminRequest } from "./admin-form.tsx";
import { LocalDate } from "./ui.tsx";

// What is used now, and what counts toward it.
const labels: Record<PlatformLimit, { name: string; counts: string }> = {
  concurrentRuns: {
    name: "Runs at once",
    counts: "More runs wait for a free place.",
  },
  monthlyCents: {
    name: "Spending this month",
    counts:
      "All runs count, also on a customer's own key. A run in progress counts as its full cost limit.",
  },
  dailyCreditCents: {
    name: "Lux credits, last 24 hours",
    counts: "Runs that customers pay for with Lux credits.",
  },
};
const order = Object.keys(labels) as PlatformLimit[];
const amount = (name: PlatformLimit, value: number) =>
  name === "concurrentRuns" ? String(value) : moneyText(value);

// The limits that every account shares. At one of them, Lux stops starting runs
// for everybody.
export default function AdminLimits({
  owner,
  csrf,
  view,
  people,
}: {
  owner: string;
  csrf: string;
  view: PlatformLimitsView;
  people: Record<string, string | undefined>;
}) {
  const router = useRouter();
  const [editing, setEditing] = useState<PlatformLimit>();
  const request = adminRequest(owner, csrf);
  return (
    <main className="admin-main admin-people">
      <div className="admin-heading">
        <h1>Limits for all accounts</h1>
      </div>
      {view.warnings.map((warning) => (
        <Banner key={warning} variant="alert" title={warning} />
      ))}
      <Table>
        <Table.Header>
          <Table.Row>
            <Table.Head>Limit</Table.Head>
            <Table.Head>Used</Table.Head>
            <Table.Head aria-label="Actions" />
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {order.map((name) => {
            const item = view.limits[name];
            return item ? (
              <Table.Row key={name}>
                <Table.Cell>
                  {labels[name].name}
                  <p className="admin-people-intro">{labels[name].counts}</p>
                </Table.Cell>
                <Table.Cell>
                  {amount(name, item.used)} of {amount(name, item.limit)}
                </Table.Cell>
                <Table.Cell>
                  {view.canChange ? (
                    <div className="admin-people-actions">
                      <Button
                        variant="secondary"
                        aria-label={`Change ${platformLimitNames[name]}`}
                        onClick={() => setEditing(name)}
                      >
                        Change
                      </Button>
                    </div>
                  ) : null}
                </Table.Cell>
              </Table.Row>
            ) : null;
          })}
        </Table.Body>
      </Table>
      {view.changes.length ? (
        <section className="admin-limit-changes">
          <h2>Changes</h2>
          <ul>
            {view.changes.map((change) => (
              <li key={change.changedAt}>
                {order
                  .filter((name) => change.next[name] !== undefined)
                  .map(
                    (name) =>
                      `${platformLimitNames[name]}: ${amount(name, change.previous[name]!)} to ${amount(name, change.next[name]!)}`,
                  )
                  .join(", ")}
                <p className="admin-people-intro">
                  {change.reason} ·{" "}
                  {change.userId
                    ? people[change.userId] || change.userId
                    : "Unknown"}{" "}
                  · <LocalDate value={change.changedAt} />
                </p>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {editing ? (
        <LimitDialog
          name={editing}
          use={view.limits[editing]!}
          request={request}
          saved={() => router.refresh()}
          close={() => setEditing(undefined)}
        />
      ) : null}
    </main>
  );
}

function LimitDialog({
  name,
  use,
  request,
  saved,
  close,
}: {
  name: PlatformLimit;
  use: { limit: number; used: number };
  request: AdminRequest;
  saved: () => void;
  close: () => void;
}) {
  const money = name !== "concurrentRuns";
  const [value, setValue] = useState(
    String(money ? use.limit / 100 : use.limit),
  );
  const next = Math.round(Number(value) * (money ? 100 : 1));
  // Runs that already started finish, so only new ones are affected.
  const stops = next > 0 && next <= use.used;
  return (
    <AdminDialog
      title={platformLimitNames[name]}
      description={`Applies to all accounts now. ${amount(name, use.used)} is in use.`}
      submitLabel="Change limit"
      save={async (reason) => {
        await request("/api/operator/limits", "PUT", { [name]: next, reason });
        saved();
      }}
      close={close}
    >
      <Input
        label={money ? "Limit (USD)" : "Limit"}
        description={
          stops
            ? money
              ? "Lux already used this much, so no new run can start."
              : "This many runs are already working, so new runs wait."
            : undefined
        }
        type="number"
        min={money ? 0.01 : 1}
        max={platformLimitBounds[name] / (money ? 100 : 1)}
        step={money ? "0.01" : "1"}
        required
        value={value}
        onValueChange={setValue}
      />
    </AdminDialog>
  );
}
