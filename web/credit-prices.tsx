import { Collapsible } from "@cloudflare/kumo/components/collapsible";
import { Table } from "@cloudflare/kumo/components/table";
import { creditPrices } from "../app/pricing-content.ts";

// Four columns must fit the dialog on a phone.
const CELL = { paddingInline: "var(--space-2)" };
const NUMBER = "text-right whitespace-nowrap tabular-nums";

// The homepage's price list, for someone who is about to pay with credits.
// The homepage opens the dashboard for them, so a link there can't show it.
export function CreditPrices() {
  const prices = creditPrices(Date.now());
  return (
    <Collapsible.Root className="usage-estimate-breakdown">
      <Collapsible.DefaultTrigger>See all prices</Collapsible.DefaultTrigger>
      <Collapsible.DefaultPanel className="usage-estimate-details">
        <div className="usage-estimate-content">
          <p>
            {prices.example} {prices.fee}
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
