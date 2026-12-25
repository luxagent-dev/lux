import { Collapsible } from "@cloudflare/kumo/components/collapsible";
import { Table } from "@cloudflare/kumo/components/table";
import { useEffect, useState } from "react";
import { creditPrices } from "../app/pricing-content.ts";
import { centsText } from "../src/pricing.ts";
import type { Account, RequestFn } from "./model.ts";

// Four columns must fit the dialog on a phone.
const CELL = { paddingInline: "var(--space-2)" };
const NUMBER = "text-right whitespace-nowrap tabular-nums";

/** The limit Lux enforces for the open workspace, or nothing until it is known. */
export function useMonthlyLimit(request: RequestFn) {
  const [limit, setLimit] = useState("");
  useEffect(() => {
    let active = true;
    request<Account>("/api/account").then(
      ({ limits }) => {
        if (active)
          setLimit(
            `Your monthly spending limit is ${centsText(limits.monthly_cents)}.`,
          );
      },
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [request]);
  return limit;
}

// The homepage's price list, for someone who is about to pay with credits.
// The homepage opens the dashboard for them, so a link there can't show it.
// Give `limit` where the card fee and the monthly limit are not already shown.
export function CreditPrices({ limit }: { limit?: string }) {
  const prices = creditPrices(Date.now());
  return (
    <Collapsible.Root className="usage-estimate-breakdown">
      <Collapsible.DefaultTrigger>See all prices</Collapsible.DefaultTrigger>
      <Collapsible.DefaultPanel className="usage-estimate-details">
        <div className="usage-estimate-content">
          <p>
            {prices.example}
            {limit === undefined ? null : ` ${prices.fee} ${limit}`}
          </p>
          <p>{prices.text}</p>
          <Table>
            <Table.Header>
              <Table.Row>
                <Table.Head style={CELL}>Model</Table.Head>
                <Table.Head style={CELL} className="text-right">
                  Input
                </Table.Head>
                <Table.Head style={CELL} className="text-right">
                  Cached input
                </Table.Head>
                <Table.Head style={CELL} className="text-right">
                  Output
                </Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {prices.models.map(({ name, input, cached, output }) => (
                <Table.Row key={name}>
                  <Table.Cell style={CELL} className="whitespace-nowrap">
                    {name}
                  </Table.Cell>
                  <Table.Cell style={CELL} className={NUMBER}>
                    {input}
                  </Table.Cell>
                  <Table.Cell style={CELL} className={NUMBER}>
                    {cached}
                  </Table.Cell>
                  <Table.Cell style={CELL} className={NUMBER}>
                    {output}
                  </Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table>
          <p>
            {prices.browser} {prices.cached}
          </p>
        </div>
      </Collapsible.DefaultPanel>
    </Collapsible.Root>
  );
}
