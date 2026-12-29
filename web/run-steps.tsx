import { Accordion } from "./uiarc/accordion/accordion";
import StatusDot from "./uiarc/status-dot/status-dot";
import { date, type Detail } from "./model";
export function RunSteps({ detail }: { detail: Detail }) {
  const { run, events, findings } = detail;
  const duration = Math.max(
    0,
    Math.floor(
      (Date.parse(run.completedAt || run.createdAt) -
        Date.parse(run.createdAt)) /
        1000,
    ),
  );
  const steps = events.map((event) => ({
    title: event.message,
    content: <time dateTime={event.createdAt}>{date(event.createdAt)}</time>,
  }));
  return (
    <section className="run-steps" aria-label="Run steps">
      <div className="run-summary">
        <h3>Steps</h3>
        <span>
          <StatusDot status="online" label="Completed" pulse={false} />{" "}
          {Math.floor(duration / 60)}:{String(duration % 60).padStart(2, "0")}
        </span>
      </div>
      <Accordion
        defaultOpen={-1}
        items={[
          { title: "Run instructions", content: run.snapshot.agent.task },
          ...steps,
          {
            title:
              findings.length +
              " " +
              (findings.length === 1 ? "finding" : "findings"),
            content: findings.length
              ? findings.map((f) => (
                  <a key={f.id} href={"#finding/" + f.id}>
                    {f.title}
                  </a>
                ))
              : "No findings reported.",
          },
        ]}
      />
    </section>
  );
}
