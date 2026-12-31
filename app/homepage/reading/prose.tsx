import type { ReactElement } from "react";
import Markdown, { type Components } from "react-markdown";
import { PublicLink } from "../action-link.tsx";
import { CodeBlock } from "./code-block.tsx";

/** The longest line of text on a page people read. */
export const MEASURE = "max-w-[40rem]";
/** The column of a page with nothing beside it. */
export const COLUMN = `reading-column mx-auto ${MEASURE}`;
export const TEXT = "text-[1.125rem] leading-[1.75rem] text-[#c4c4c2]";
export const HEADING =
  "serif mt-14 scroll-mt-28 text-[1.875rem] leading-[1.12] text-ink outline-none lg:mt-16";
const SUBHEADING = "mt-10 text-[1.125rem] font-[650] leading-6 text-ink";
export const LINK =
  "rounded-[0.25rem] font-medium text-[#ededeb] underline decoration-white/25 underline-offset-[0.1875rem] transition-colors hover:decoration-white/80";
const LIST = "mt-4 flex flex-col gap-2 pl-5 marker:text-[#858585] [&_p]:mt-0";

const components: Components = {
  h2: ({ children }) => <h2 className={HEADING}>{children}</h2>,
  h3: ({ children }) => <h3 className={SUBHEADING}>{children}</h3>,
  p: ({ children }) => <p className="mt-4">{children}</p>,
  ul: ({ children }) => <ul className={`${LIST} list-disc`}>{children}</ul>,
  ol: ({ children }) => <ol className={`${LIST} list-decimal`}>{children}</ol>,
  li: ({ children }) => <li className="pl-1">{children}</li>,
  strong: ({ children }) => (
    <strong className="font-[650] text-ink">{children}</strong>
  ),
  a: ({ href, children }) => (
    <PublicLink href={href} className={LINK}>
      {children}
    </PublicLink>
  ),
  code: ({ children }) => (
    <code className="rounded-[0.25rem] bg-white/[0.07] px-[0.3em] py-[0.1em] font-mono text-[0.95em] whitespace-nowrap text-ink">
      {children}
    </code>
  ),
  pre({ node }) {
    const code = node?.children[0];
    if (code?.type !== "element") return null;
    const child = code.children[0];
    const text = child?.type === "text" ? child.value.trimEnd() : "";
    const language = String(code.properties.className);
    const meta = String((code.data as { meta?: string } | undefined)?.meta);
    const mark = (name: string) =>
      new RegExp(`${name}="([^"]*)"`).exec(meta)?.[1];
    return (
      <CodeBlock
        code={text}
        kind={
          language.includes("language-text")
            ? "prompt"
            : language.includes("language-bash")
              ? "command"
              : "example"
        }
        wrong={mark("wrong")}
        right={mark("right")}
      />
    );
  },
  // A picture's title gives its size when it isn't a whole screen.
  img({ src, alt, title }) {
    const [width, height] = (title ?? "1120x700").split("x").map(Number);
    return (
      <img
        src={src}
        alt={alt}
        width={width}
        height={height}
        loading="lazy"
        className="w-full rounded-[0.625rem] border border-white/[0.1]"
      />
    );
  },
};

/** Markdown in the homepage's type. */
export function Prose({
  children,
  className = `${MEASURE} ${TEXT}`,
}: {
  children: string;
  className?: string;
}): ReactElement {
  return (
    <div className={className}>
      <Markdown components={components}>{children}</Markdown>
    </div>
  );
}
