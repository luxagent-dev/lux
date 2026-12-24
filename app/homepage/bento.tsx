import { runs } from "./content/demo.ts";
import { features } from "./content/site.ts";
import type { FeatureCell, Run } from "./content/types.ts";
import { ActionLink } from "./action-link.tsx";
import { Icon } from "./icons.tsx";
import { Section, SectionHeading } from "./ui.tsx";

const line = "border-t border-line";
const lead = "pb-3 text-[1.0625rem] leading-6 text-[#8a8a8a]";

function Rows({
  rows,
}: {
  rows: { name: string; value: string; bad?: boolean }[];
}) {
  return (
    <dl>
      {rows.map(({ name, value, bad }) => (
        <div
          key={name}
          className={`flex items-baseline justify-between gap-4 py-3 text-[1.0625rem] leading-6 ${line}`}
        >
          <dt className="text-[#a8a8a6]">{name}</dt>
          <dd
            className={`text-right font-medium tabular-nums ${bad ? "text-danger" : "text-ink"}`}
          >
            {value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** The case under a card's point. People are read from the workspace the console shows. */
function Case({ cell }: { cell: FeatureCell }) {
  switch (cell.kind) {
    case "rows":
      return (
        <>
          <p className={lead}>{cell.lead}</p>
          <Rows rows={cell.rows} />
        </>
      );
    case "people":
      return (
        <Rows
          rows={(runs.find((r) => r.id === cell.run) as Run).people.map(
            (p) => ({ name: p.name, value: p.who }),
          )}
        />
      );
    case "list":
      return (
        <ul>
          {cell.items.map(({ icon, text }) => (
            <li
              key={text}
              className={`flex items-center gap-3 py-3 text-[1.0625rem] font-medium leading-6 text-ink ${line}`}
            >
              <Icon
                name={icon}
                className="size-[1.25rem] shrink-0 text-[#8a8a8a]"
              />
              {text}
            </li>
          ))}
        </ul>
      );
    case "covered":
      return (
        <div className="relative mb-4 overflow-hidden rounded-[0.75rem] border border-line-strong bg-[#101010] px-4 pt-4">
          <p className="text-[1.0625rem] leading-6 text-danger">
            {cell.message}
          </p>
          {/* pulled up over the message, as in the finding */}
          <p className="relative -mx-4 -mt-[0.6875rem] border-t border-white/[0.1] bg-[#171717] p-3">
            <span className="flex h-11 items-center justify-center rounded-full bg-cream text-[1.0625rem] font-medium text-[#141414]">
              {cell.button}
            </span>
          </p>
        </div>
      );
  }
}

function End({ text, good }: FeatureCell["end"]) {
  return (
    <p
      className={`flex items-center gap-2 pt-4 text-[1.125rem] font-[650] leading-6 text-ink ${line}`}
    >
      {good !== undefined && (
        <Icon
          name={good ? "check" : "close"}
          className={`size-[1.25rem] shrink-0 ${good ? "text-success" : "text-danger"}`}
          stroke={2.2}
        />
      )}
      {text}
    </p>
  );
}

export function Bento() {
  return (
    <Section id="features" label={features.label}>
      <SectionHeading heading={features} layout="left" />
      <div className="overflow-hidden rounded-[1.25rem] border border-line-strong bg-card">
        <div className="-mb-px -mr-px grid grid-cols-[minmax(0,1fr)] md:grid-cols-2 lg:grid-cols-3">
          {features.cells.map((cell) => (
            <article
              key={cell.id}
              id={cell.id}
              className="anchor group relative flex flex-col border-b border-r border-line-strong p-6 transition-colors duration-300 hover:bg-white/[0.018] sm:p-8"
            >
              <h3 className="serif text-[1.875rem] leading-[1.12] text-ink [text-wrap:balance]!">
                {/* the link covers the whole cell */}
                <ActionLink
                  to={cell}
                  className="before:absolute before:inset-0 before:rounded-[inherit] focus-visible:outline-none focus-visible:before:outline-2 focus-visible:before:-outline-offset-4 focus-visible:before:outline-cream"
                >
                  {cell.title}
                </ActionLink>
              </h3>
              <div className="mt-auto pt-8">
                <Case cell={cell} />
                <End {...cell.end} />
              </div>
            </article>
          ))}
        </div>
      </div>
    </Section>
  );
}
