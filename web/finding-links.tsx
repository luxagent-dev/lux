import { Button, LinkButton } from "@cloudflare/kumo/components/button";
import { LinkIcon, CopyIcon, DownloadIcon } from "./icons.tsx";
import type { Finding } from "../src/domain.ts";
import { ControlTooltip } from "./ui.tsx";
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

export function FindingReportActions({
  finding,
  url,
  notify,
}: {
  finding: Finding;
  url?: URL;
  notify: (message: string) => void;
}) {
  return (
    <div
      className="finding-report-actions"
      role="group"
      aria-label="Report actions"
    >
      {url ? (
        <ControlTooltip label="Copy link" portal placement="below">
          <Button
            variant="ghost"
            className="finding-report-action"
            icon={<LinkIcon />}
            aria-label="Copy link"
            onClick={() =>
              void navigator.clipboard.writeText(url.href).then(
                () => notify("Link copied."),
                () => notify("Could not copy the link."),
              )
            }
          >
            <span className="finding-report-action-label">Copy link</span>
          </Button>
        </ControlTooltip>
      ) : null}
      <ControlTooltip label="Copy report" portal placement="below">
        <Button
          variant="ghost"
          className="finding-report-action"
          icon={<CopyIcon />}
          aria-label="Copy report"
          onClick={() => void copyFindingReport(finding, notify)}
        >
          <span className="finding-report-action-label">Copy report</span>
        </Button>
      </ControlTooltip>
      <ControlTooltip label="Download report" portal placement="below">
        <LinkButton
          variant="ghost"
          className="finding-report-action"
          icon={<DownloadIcon />}
          aria-label="Download report"
          href={`/api/findings/${finding.id}/report`}
        >
          <span className="finding-report-action-label">Download</span>
        </LinkButton>
      </ControlTooltip>
    </div>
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
