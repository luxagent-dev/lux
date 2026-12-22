import type { Page } from "playwright";

const isTimeout = (error: unknown): error is Error =>
  error instanceof Error && error.name === "TimeoutError";

const COVERED = "is covered by";

// Playwright reports an action that timed out as a log of every attempt, with
// whole elements in it. Say what stopped the action instead. The last attempt
// counts: an element can be disabled first and covered later.
const reasons: [RegExp, (match: RegExpMatchArray) => string][] = [
  [
    /(<[^\n]*>) (?:from (<[^\n]*>) subtree )?intercepts pointer events/g,
    (match) => `${COVERED} ${openingTag(match[2] || match[1]!)}`,
  ],
  [/element is not enabled/g, () => "is disabled"],
  [/element is not visible/g, () => "is on the page but not visible"],
  [/element is not editable/g, () => "is read-only"],
  [/element is not stable/g, () => "keeps moving"],
  [
    /element is outside of the viewport/g,
    () => "is outside the visible page and can't be scrolled into view",
  ],
];

// The attributes a person or an agent can recognize an element by.
function openingTag(element: string) {
  const [, name = "an element", attributes = ""] =
    element.match(/^<([\w-]+)([^>]*)/) || [];
  const known = [
    ...attributes.matchAll(/\s(id|role|aria-label|title)="([^"]{1,80})"/g),
  ].map((match) => ` ${match[1]}="${match[2]}"`);
  return `<${name}${known.join("")}>`;
}

// The backdrop that covers a page behind a dialog has no name of its own.
async function openDialog(page: Page) {
  const name = await page
    .locator("dialog[open],[role=dialog],[role=alertdialog]")
    .filter({ visible: true })
    .last()
    .evaluate(
      (dialog) => {
        const labels = (dialog.getAttribute("aria-labelledby") || "")
          .split(/\s+/)
          .map((id) => id && document.getElementById(id));
        const named = labels.find(Boolean) || dialog.querySelector("h1,h2,h3");
        if ([dialog, named].some((node) => node?.closest("[data-private]")))
          return "";
        return dialog.getAttribute("aria-label") || named?.textContent || "";
      },
      undefined,
      { timeout: 1000 },
    )
    .catch(() => undefined);
  if (name === undefined) return;
  const short = name.replace(/\s+/g, " ").trim().slice(0, 100);
  return short ? `the open dialog "${short}"` : "an open dialog";
}

const MISSING = "was not found: nothing on the page matches it";

export async function blockedAction(
  error: unknown,
  selector: string | undefined,
  page: Page | undefined,
  // What to look at once the time is up. A wait names the state it wanted.
  look: {
    wanted?: string;
    present: () => Promise<boolean>;
    inFrame: () => Promise<string | undefined>;
  },
): Promise<unknown> {
  if (!isTimeout(error) || !selector) return error;
  const log = error.message;
  const waited = log.match(/Timeout (\d+)ms/)?.[1];
  const failure = async (reason: string) => {
    const framed = reason === MISSING && (await look.inFrame());
    const why = framed ? `is inside a frame. Use ${framed}` : reason;
    const seconds = Math.round(Number(waited) / 100) / 10;
    return new Error(
      `${selector} ${why}.${waited ? ` Lux waited ${seconds} second${seconds === 1 ? "" : "s"}.` : ""}`,
      { cause: error },
    );
  };
  if (look.wanted === "hidden") return failure("is still visible");
  if (look.wanted === "detached") return failure("is still on the page");
  if (look.wanted)
    return failure(
      (await look.present()) ? "is on the page but not visible" : MISSING,
    );
  const last = reasons
    .flatMap(([pattern, say]) => {
      const match = [...log.matchAll(pattern)].at(-1);
      return match ? [{ at: match.index, reason: say(match) }] : [];
    })
    .sort((a, b) => b.at - a.at)[0];
  // The action went ahead after that, so something else held it up.
  if (last && /performing \w+ action/.test(log.slice(last.at))) return error;
  const dialog =
    page && last?.reason.startsWith(COVERED) && (await openDialog(page));
  const reason =
    (dialog ? `${COVERED} ${dialog}` : last?.reason) ??
    (/waiting for locator/.test(log) && !/resolved to/.test(log)
      ? MISSING
      : undefined);
  return reason ? failure(reason) : error;
}

// A label is optional, so a page that changes while Lux reads it is fine. An
// element that never appears is not: the action would wait for it again.
export function noLabel(error: unknown) {
  if (isTimeout(error)) throw error;
  return "";
}
