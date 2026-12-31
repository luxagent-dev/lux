"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "./arc/button.tsx";
import { Input } from "@cloudflare/kumo/components/input";

import type { PlatformLimitsView } from "../src/operator-limits.ts";
import {
  platformLimitBounds,
  platformLimitNames,
  type PlatformLimit,
} from "../src/platform-limit-inputs.ts";
import { moneyText } from "../src/pricing.ts";
import { AdminDialog, adminRequest, type AdminRequest } from "./admin-form.tsx";

// What is used now, and what counts toward it.
const labels: Record<PlatformLimit, { counts: string }> = {
  concurrentRuns: {
    counts: "More runs wait for a free place.",
  },
  monthlyCents: {
    counts:
      "All runs count, also on a customer's own key. A run in progress counts as its full cost limit.",
  },
  dailyCreditCents: {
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
    <main className="admin-main admin-directory">
      <div className="admin-heading">
        <h1 aria-label="Limits for all accounts">Limits</h1>
      </div>
      <div className="admin-bar">All accounts</div>
      {view.warnings.map((warning) => (
        <Banner key={warning} variant="alert" title={warning} />
      ))}
      <div className="admin-list">
        {order.map((name) => {
          const item = view.limits[name];
          return item ? (
            <div key={name} className="limit-row">
              <b>{platformLimitNames[name]}</b>
              <span>
                {amount(name, item.used)} of {amount(name, item.limit)}
              </span>
              {view.canChange ? (
                <Button
                  aria-label={`Change ${platformLimitNames[name]}`}
                  onClick={() => setEditing(name)}
                >
                  Change
                </Button>
              ) : null}
            </div>
          ) : null;
        })}
      </div>
      {view.changes.length ? (
        <section>
          <h2 className="admin-subhead">Changes</h2>
          <div className="admin-list">
            {view.changes.map((change) => (
              <div key={change.changedAt} className="change-row">
                <div>
                  <b>
                    {order
                      .filter((name) => change.next[name] !== undefined)
                      .map(
                        (name) =>
                          `${platformLimitNames[name]}: ${amount(name, change.previous[name]!)} to ${amount(name, change.next[name]!)}`,
                      )
                      .join(", ")}
                  </b>
                  <small>
                    {change.reason} ·{" "}
                    {change.userId
                      ? people[change.userId] || change.userId
                      : "Unknown"}
                  </small>
                </div>
                <small title={new Date(change.changedAt).toUTCString()}>
                  {new Date(change.changedAt).toLocaleDateString("en-US", {
                    month: "short",
                    day: "numeric",
                    timeZone: "UTC",
                  })}
                </small>
              </div>
            ))}
          </div>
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
      description={`Applies to all accounts now. ${amount(name, use.used)} is in use. ${labels[name].counts}`}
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
