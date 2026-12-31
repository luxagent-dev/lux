import { asMarkdown, md } from "fumadocs-core/server";
import type { ComponentProps, ReactNode } from "react";
import { Code, Samples } from "./code.tsx";
import { Icon } from "./icons.tsx";
import { DocsLink } from "./link.tsx";
import { LINK, MONO } from "./look.ts";
import { Operation } from "./operation.tsx";

const LIST = "mt-3.5 flex flex-col gap-1.5 pl-5 marker:text-sub [&_p]:mt-0";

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
  if (target) return target === "search" ? null : md`(Picture: ${alt})`;
  return (["dark", "light"] as const).map((mode) => (
    <img
      key={mode}
      src={`/pictures/${name}-${mode}.webp`}
      alt={alt}
      width={width}
      height={height}
      loading="lazy"
      className={`${mode}-only my-6 h-auto w-full rounded-[0.875rem] border border-line`}
    />
  ));
}

/** Something to know before going on. Few pages need one. */
function Note({ children }: { children: ReactNode }) {
  if (asMarkdown()) return <>{children}</>;
  return (
    <aside
      aria-label="Note"
      className="mt-5 flex gap-3 rounded-[0.875rem] bg-accent-soft px-4 py-3.5 text-[0.9375rem] leading-[1.5rem] text-name [&_p]:mt-0"
    >
      <Icon name="info" className="mt-1 size-4 text-accent" />
      <div className="min-w-0">{children}</div>
    </aside>
  );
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
      <DocsLink
        href={href}
        className="group flex items-center justify-between gap-6 rounded-[0.5rem] py-3.5"
      >
        <span>
          <span className="block font-medium text-ink">{title}</span>
          <span className="block text-[0.875rem] leading-[1.375rem] text-nav">
            {text}
          </span>
        </span>
        <Icon
          name="chevron"
          className="size-4 text-sub transition-[color,translate] duration-150 group-hover:translate-x-0.5 group-hover:text-ink"
        />
      </DocsLink>
    </li>
  );
}

const cell = "py-3 pr-6 text-left align-top last:pr-0";
export const mdx = {
  h2: ({ id, children }: ComponentProps<"h2">) => (
    <h2
      id={id}
      className="mt-10 scroll-mt-6 text-[1.0625rem] font-[550] leading-6 tracking-[-0.005em] text-ink"
    >
      <a href={`#${id}`} className="rounded-[0.25rem]">
        {children}
      </a>
    </h2>
  ),
  h3: ({ id, children }: ComponentProps<"h3">) => (
    <h3
      id={id}
      className="mt-7 scroll-mt-6 text-[0.9375rem] font-[550] leading-6 text-ink"
    >
      <a href={`#${id}`} className="rounded-[0.25rem]">
        {children}
      </a>
    </h3>
  ),
  p: (props: ComponentProps<"p">) => <p className="mt-3.5" {...props} />,
  ul: (props: ComponentProps<"ul">) => (
    <ul className={`${LIST} list-disc`} {...props} />
  ),
  ol: (props: ComponentProps<"ol">) => (
    <ol className={`${LIST} list-decimal`} {...props} />
  ),
  li: (props: ComponentProps<"li">) => (
    <li className="pl-1 [&>figure]:mb-3 [&>figure]:mt-3" {...props} />
  ),
  strong: (props: ComponentProps<"strong">) => (
    <strong className="font-[550] text-ink" {...props} />
  ),
  a: ({ href = "", ...props }: ComponentProps<"a">) => (
    <DocsLink href={href} className={LINK} {...props} />
  ),
  code: (props: ComponentProps<"code">) => <code className={MONO} {...props} />,
  pre: Code,
  table: (props: ComponentProps<"table">) => (
    <div
      className="mt-5 overflow-x-auto"
      tabIndex={0}
      role="group"
      aria-label="Table"
    >
      <table
        className="w-full border-collapse text-[0.875rem] leading-[1.375rem] sm:[&_td:first-child]:whitespace-nowrap [&_thead:not(:has(th:not(:empty)))]:hidden [&_tr:last-child>td]:border-b-0"
        {...props}
      />
    </div>
  ),
  th: (props: ComponentProps<"th">) => (
    <th
      className={`${cell} border-b border-line pt-0 text-[0.8125rem] font-medium text-sub`}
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
  Samples,
  Note,
};
