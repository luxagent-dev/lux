import type { PreviewReport } from "../src/domain.ts";
import { BugIcon, CheckIcon, MinusIcon } from "./icons.tsx";

// Each flow of a pull request test: what works, what broke, and what Lux did
// not test, with the reason.
export function CheckTests({
  tested,
  notTested,
}: Pick<PreviewReport, "tested" | "notTested">) {
  if (!tested.length && !notTested.length) return null;
  return (
    <section className="check-tests">
      <h3>Tests</h3>
      <ul>
        {[...tested]
          .sort((a, b) => a.result.localeCompare(b.result))
          .map(({ flow, result }) => (
            <li key={flow} data-result={result}>
              {result === "bug" ? (
                <BugIcon aria-hidden={false} role="img" aria-label="Bug" />
              ) : (
                <CheckIcon aria-hidden={false} role="img" aria-label="Works" />
              )}
              <p>{flow}</p>
            </li>
          ))}
        {notTested.map(({ flow, reason }) => (
          <li key={flow}>
            <MinusIcon />
            <p>
              {flow}
              <span>Not tested. {reason}</span>
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}
