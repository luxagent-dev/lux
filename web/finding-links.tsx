import type { ReactElement } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { IconFiles2Outline18 as CopyIcon } from "nucleo-ui-essential-outline-18";
import { ControlTooltip } from "./ui.tsx";
import { reproductionSteps } from "../src/finding-steps.ts";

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

const URL_PATTERN = /https?:\/\/[^\s<>"'`]+/g;
// Sentence punctuation after a URL belongs to the sentence, not the address.
const TRAILING = /[.,;:!?)\]}]+$/;

function linkUrls(text: string, keyPrefix: string) {
  const parts: (string | ReactElement)[] = [];
  let last = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    const raw = match[0];
    const address = raw.replace(TRAILING, "");
    const start = match.index;
    if (!webUrl(address)) continue;
    parts.push(text.slice(last, start));
    parts.push(
      <ExternalLink key={`${keyPrefix}-${start}`} href={address}>
        {address}
      </ExternalLink>,
    );
    last = start + address.length;
  }
  parts.push(text.slice(last));
  return parts;
}

// Agents quote code with backticks and paste URLs into findings.
export function FindingText({ text }: { text: string }) {
  return text
    .split(/(`[^`\n]+`)/)
    .flatMap((part, index) =>
      index % 2 ? (
        <code key={index}>{part.slice(1, -1)}</code>
      ) : (
        linkUrls(part, String(index))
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
