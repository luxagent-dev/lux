import { asMarkdown } from "fumadocs-core/server";
import {
  Children,
  isValidElement,
  type ComponentProps,
  type ReactNode,
} from "react";
import { LANGUAGES, colored, numbersOf } from "../lib/code.ts";
import { CodeTabs } from "./code-tabs.tsx";
import { CopyButton } from "./copy.tsx";
import { ICON_BUTTON } from "./look.ts";

type Sample = {
  language: string;
  title: string;
  text: string;
  lines: Set<number>;
};

/** The code inside a <pre> of MDX. */
function read(pre: ReactNode): Sample[] {
  if (!isValidElement<ComponentProps<"pre">>(pre)) return [];
  const code = pre.props.children;
  if (!isValidElement<Record<string, string>>(code)) return [];
  const { className = "", children } = code.props;
  const language = /language-(\w+)/.exec(className)?.[1] ?? "text";
  return [
    {
      language,
      title: code.props["data-title"] ?? LANGUAGES[language] ?? language,
      text: String(children).trimEnd(),
      lines: numbersOf(code.props["data-lines"]),
    },
  ];
}

const KINDS = {
  word: "text-accent",
  string: "text-code-string",
  number: "text-code-number",
  comment: "text-sub",
  "": undefined,
};

function Lines({ sample }: { sample: Sample }) {
  const message = sample.language === "text";
  return (
    <pre
      tabIndex={0}
      className={`overflow-x-auto py-4 font-mono text-[0.8125rem] leading-[1.375rem] text-text focus-visible:-outline-offset-2 ${message ? "whitespace-pre-wrap" : "max-sm:whitespace-pre-wrap max-sm:[overflow-wrap:anywhere]"}`}
    >
      <code className={`block ${message ? "" : "sm:w-max sm:min-w-full"}`}>
        {colored(sample.text, sample.language).map((line, at) => (
          <span
            key={at}
            className={`block px-[1.125rem] ${sample.lines.has(at + 1) ? "bg-accent-soft" : ""}`}
          >
            {line.map(({ text, kind }, index) => (
              <span key={index} className={KINDS[kind]}>
                {text}
              </span>
            ))}
            {"\n"}
          </span>
        ))}
      </code>
    </pre>
  );
}

const BOX =
  "mt-5 overflow-hidden rounded-[1.125rem] border border-line bg-raised first:mt-0";

/** A block of code: what it is, a button to copy it, and the lines. */
export function Code(props: ComponentProps<"pre">) {
  const sample = read(<pre {...props} />)[0];
  if (!sample) return null;
  return (
    <figure className={BOX}>
      <figcaption className="flex h-[2.625rem] items-center justify-between border-b border-line pl-[1.125rem] pr-1.5 text-[0.8125rem] text-nav max-lg:h-12">
        {sample.title}
        <CopyButton
          text={sample.text}
          label="Copy"
          className={`no-print ${ICON_BUTTON}`}
        />
      </figcaption>
      <Lines sample={sample} />
    </figure>
  );
}

const TABS: Record<string, string> = { bash: "cURL" };

/** The same request in several languages. One choice changes every sample. */
export function Samples({ children }: { children: ReactNode }) {
  if (asMarkdown()) return <>{children}</>;
  const samples = Children.toArray(children).flatMap(read);
  return (
    <CodeTabs
      className={BOX}
      samples={samples.map((sample) => ({
        language: sample.language,
        name: TABS[sample.language] ?? sample.title,
        text: sample.text,
        lines: <Lines sample={sample} />,
      }))}
    />
  );
}
