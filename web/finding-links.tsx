import { fixTestResult, reproductionResult } from "../src/test-result-copy.ts";
import type { Finding } from "../src/domain.ts";
import { reproductionSteps } from "../src/finding-steps.ts";
import { findingTextParts } from "../src/finding-text.ts";

// Only web addresses become links; other schemes stay plain text.
export function webUrl(value: string, origin?: string) {
  // A bare label such as "Checkout page" is not a path on the project site.
  if (!/^(?:https?:\/\/|\/(?!\/))/i.test(value)) return undefined;
  try {
    const url = new URL(value, origin);
    return ["http:", "https:"].includes(url.protocol) ? url : undefined;
  } catch {
    return undefined;
  }
}

// Site and path only: the query string can be long and can carry tokens.
export function urlLabel(url: URL) {
  return `${url.host}${url.pathname === "/" ? "" : url.pathname}`;
}

export function ExternalLink({
  href,
  children,
  className,
}: {
  href: string;
  children: string;
  className?: string;
}) {
  return (
    <a
      className={className}
      href={href}
      target="_blank"
      rel="noopener noreferrer"
    >
      {children}
    </a>
  );
}

// Agents quote code with backticks, name fields like automatic_tax, and
// paste URLs into findings.
export function FindingText({ text }: { text: string }) {
  return findingTextParts(text).map((part, index) =>
    part.kind === "code" ? (
      <code key={index}>{part.value}</code>
    ) : part.kind === "link" && webUrl(part.value) ? (
      <ExternalLink key={index} href={part.value}>
        {part.value.replace(/^https?:\/\//i, "")}
      </ExternalLink>
    ) : (
      part.value
    ),
  );
}

export function copyFindingReport(
  finding: Pick<
    Finding,
    | "title"
    | "impact"
    | "expected"
    | "actual"
    | "surface"
    | "steps"
    | "rootCause"
    | "sourceCode"
    | "reproduction"
    | "fixTest"
    | "suggestedFix"
    | "verification"
  >,
  notify: (message: string) => void,
) {
  return navigator.clipboard
    .writeText(
      [
        finding.title,
        finding.impact ? `Impact: ${finding.impact}` : "",
        `Expected: ${finding.expected}`,
        `Actual: ${finding.actual}`,
        `Surface: ${finding.surface}`,
        finding.rootCause ? `Root cause: ${finding.rootCause}` : "",
        ...(finding.sourceCode ?? []).map(({ url }) => `Code: ${url}`),
        reproductionResult(finding)?.text ?? "",
        fixTestResult(finding)?.text ?? "",
        `Steps: ${finding.steps}`,
        finding.suggestedFix ? `Suggested fix: ${finding.suggestedFix}` : "",
        `Verification: ${finding.verification || "Pending"}`,
      ]
        .filter(Boolean)
        .join("\n\n"),
    )
    .then(() => notify("Bug report copied."))
    .catch(() => notify("The browser did not permit clipboard access."));
}

// Numbered list when the agent wrote separate steps; otherwise the text as is.
export function ReproductionSteps({ text }: { text?: string }) {
  const steps = text ? reproductionSteps(text) : undefined;
  if (!steps)
    return (
      <p className="reproduction-steps">
        <FindingText text={text || "Not recorded."} />
      </p>
    );
  return (
    <ol className="reproduction-steps">
      {steps.map((step, index) => (
        <li key={index}>
          <FindingText text={step} />
        </li>
      ))}
    </ol>
  );
}
