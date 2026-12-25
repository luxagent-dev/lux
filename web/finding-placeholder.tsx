import type { ComponentProps } from "react";
import { Pending, Placeholder } from "./loading.tsx";

function SecondLine(props: ComponentProps<typeof Placeholder>) {
  return (
    <span className="finding-placeholder-narrow">
      <Placeholder {...props} />
    </span>
  );
}

/** Laid out like the open finding, with its title when Lux already has it. */
export function FindingPlaceholder({ title }: { title?: string }) {
  return (
    <div className="finding-page finding-queue-detail">
      <div className="queue-detail-card">
        <div className="finding-bar" aria-hidden="true">
          <div className="finding-location pending">
            <Placeholder width={200} />
          </div>
          <div className="finding-report-actions pending">
            <div className="finding-placeholder-narrow finding-report-actions-pending">
              <Placeholder width={240} />
            </div>
          </div>
        </div>
        <div className="finding-heading">
          {title ? (
            <h1>{title}</h1>
          ) : (
            <div className="pending">
              <Placeholder width="62%" size="title" />
            </div>
          )}
          <Pending label="Loading finding" className="finding-facts">
            <Placeholder width={280} />
          </Pending>
        </div>
        <div className="finding-content pending">
          <div className="finding-impact">
            <Placeholder width="72%" />
            <SecondLine width="54%" />
          </div>
          <div className="finding-comparison">
            {["Expected", "Happened"].map((name) => (
              <section
                key={name}
                className={name === "Happened" ? "finding-observed" : undefined}
              >
                <h3>{name}</h3>
                <Placeholder width="86%" size="heading" />
                <SecondLine width="32%" size="heading" />
              </section>
            ))}
          </div>
        </div>
        <div
          className="finding-triage finding-triage-pending pending"
          aria-hidden="true"
        >
          {(
            [
              ["Priority", 64],
              ["Assignee", 88],
              ["Tags", 88],
            ] as const
          ).map(([name, width]) => (
            <span className="finding-value" key={name}>
              <span>{name}</span>
              <Placeholder width={width} />
            </span>
          ))}
        </div>
        <section className="finding-screenshot" aria-hidden="true">
          <h3>Screenshot</h3>
          <ScreenshotPlaceholder />
        </section>
        <div className="finding-actions-bar" aria-hidden="true">
          <div className="finding-actions finding-actions-pending" />
        </div>
      </div>
    </div>
  );
}

/** The screenshot's frame, at the size the picture will have. */
export function ScreenshotPlaceholder() {
  return (
    <div className="finding-evidence-preview pending">
      <div className="finding-evidence-caption">
        <Placeholder width={112} />
      </div>
      <div className="finding-evidence-ground" />
    </div>
  );
}
