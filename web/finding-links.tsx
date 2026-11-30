import { Button } from "@cloudflare/kumo/components/button";
import { IconFiles2Outline18 as CopyIcon } from "nucleo-ui-essential-outline-18";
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
        {part.value}
      </ExternalLink>
    ) : (
      part.value
    ),
  );
}

export function CopyLinkButton({
  url,
  notify,
}: {
  url: string;
  notify: (message: string) => void;
}) {
  return (
    <ControlTooltip label="Copy link" portal>
      <Button
        variant="ghost"
        shape="square"
        icon={<CopyIcon />}
        aria-label="Copy link"
        onClick={() =>
          void navigator.clipboard.writeText(url).then(
            () => notify("Link copied."),
            () => notify("Could not copy the link."),
          )
        }
      />
    </ControlTooltip>
  );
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
