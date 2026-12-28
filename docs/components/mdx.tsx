import { asMarkdown, md } from "fumadocs-core/server";
import Link from "next/link";
import {
  isValidElement,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
} from "react";
import { CopyButton } from "./copy.tsx";
import { Icon } from "./icons.tsx";
import { LINK, MONO } from "./look.ts";
import { Operation } from "./operation.tsx";

const LIST = "mt-4 flex flex-col gap-2 pl-6 marker:text-sub [&_p]:mt-0";

/**
 * A command and a message for an agent have a copy button. An answer or an
 * example is there to read.
 */
function Code({ children }: ComponentProps<"pre">) {
  if (!isValidElement(children)) return null;
  const { className = "", children: text } = (
    children as ReactElement<{ className?: string; children?: string }>
  ).props;
  const code = String(text).trimEnd();
  const command = /language-(ba|z)?sh/.test(className);
  const message = className.includes("language-text");
  return (
    <div className="mt-4 flex items-start overflow-hidden rounded-[0.625rem] border border-edge bg-card">
      <pre
        tabIndex={0}
        className={`min-w-0 flex-1 overflow-x-auto px-4 py-3 font-mono text-[max(0.875rem,12px)] leading-6 text-ink focus-visible:-outline-offset-2 max-sm:whitespace-pre-wrap max-sm:[overflow-wrap:anywhere] ${message ? "whitespace-pre-wrap" : ""}`}
      >
        <code>{code}</code>
      </pre>
      {(command || message) && (
        <CopyButton
          text={code}
          label={message ? "Copy message" : "Copy command"}
          className="no-print m-1.5 flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-[0.4375rem] px-2 font-ui text-[max(0.875rem,12px)] font-medium text-nav transition-colors hover:bg-active hover:text-ink max-lg:h-10"
        >
          Copy
        </CopyButton>
      )}
    </div>
  );
}

/** A real screen of the app with sample data, in the theme of the page. */
function Picture({
  name,
  alt,
  width,
  height,
}: {
  /** Its files are public/pictures/<name>-dark.webp and <name>-light.webp. */
  name: string;
  alt: string;
  width: number;
  height: number;
}) {
  const target = asMarkdown();
  if (target) return target === "search" ? alt : md`(Picture: ${alt})`;
  return (["dark", "light"] as const).map((mode) => (
    <img
      key={mode}
      src={`/pictures/${name}-${mode}.webp`}
      alt={alt}
      width={width}
      height={height}
      loading="lazy"
      className={`${mode}-only my-6 h-auto w-full rounded-[0.625rem] border border-edge`}
    />
  ));
}

/** Where to go, one line each. The whole line is the link. */
function Ways({ children }: { children: ReactNode }) {
  if (asMarkdown()) return <ul>{children}</ul>;
  return (
    <ul role="list" className="mt-6 border-t border-line">
      {children}
    </ul>
  );
}
function Way({
  href,
  title,
  text,
}: {
  href: string;
  title: string;
  text: string;
}) {
  if (asMarkdown())
    return (
      <li>
        <a href={href}>{title}</a>: {text}
      </li>
    );
  return (
    <li className="border-b border-line">
      <Link
        href={href}
        className="group flex items-center justify-between gap-6 rounded-[0.25rem] py-4"
      >
        <span>
          <span className="block font-medium text-ink">{title}</span>
          <span className="block text-[1.0625rem] leading-6 text-nav">
            {text}
          </span>
        </span>
        <Icon
          name="chevron"
          className="size-[1.25rem] text-sub transition-colors duration-100 group-hover:text-ink"
        />
      </Link>
    </li>
  );
}

const cell = "py-3 pr-6 text-left align-top last:pr-0";
export const mdx = {
  h2: ({ id, children }: ComponentProps<"h2">) => (
    <h2
      id={id}
      className="mt-14 font-serif text-[1.875rem] leading-[1.12] text-ink lg:mt-16"
    >
      <a href={`#${id}`} className="rounded-[0.25rem]">
        {children}
      </a>
    </h2>
  ),
  h3: ({ id, children }: ComponentProps<"h3">) => (
    <h3 id={id} className="mt-10 text-[1.125rem] font-[650] leading-6 text-ink">
      <a href={`#${id}`} className="rounded-[0.25rem]">
        {children}
      </a>
    </h3>
  ),
  p: (props: ComponentProps<"p">) => <p className="mt-4" {...props} />,
  ul: (props: ComponentProps<"ul">) => (
    <ul className={`${LIST} list-disc`} {...props} />
  ),
  ol: (props: ComponentProps<"ol">) => (
    <ol className={`${LIST} list-decimal`} {...props} />
  ),
  li: (props: ComponentProps<"li">) => <li className="pl-1" {...props} />,
  strong: (props: ComponentProps<"strong">) => (
    <strong className="font-[650] text-ink" {...props} />
  ),
  a: ({ href = "", ...props }: ComponentProps<"a">) => (
    <Link href={href} className={LINK} {...props} />
  ),
  code: (props: ComponentProps<"code">) => <code className={MONO} {...props} />,
  pre: Code,
  table: (props: ComponentProps<"table">) => (
    <div
      className="mt-6 overflow-x-auto"
      tabIndex={0}
      role="group"
      aria-label="Table"
    >
      <table
        className="w-full border-collapse text-[1.0625rem] leading-6 sm:[&_td:first-child]:whitespace-nowrap [&_thead:not(:has(th:not(:empty)))]:hidden [&_tr:last-child>td]:border-b-0"
        {...props}
      />
    </div>
  ),
  th: (props: ComponentProps<"th">) => (
    <th
      className={`${cell} border-b border-line pt-0 text-[max(0.9375rem,13px)] font-normal text-nav`}
      {...props}
    />
  ),
  td: (props: ComponentProps<"td">) => (
    <td className={`${cell} border-b border-line`} {...props} />
  ),
  Picture,
  Ways,
  Way,
  Operation,
};
