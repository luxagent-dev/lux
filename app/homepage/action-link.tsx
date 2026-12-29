"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  createContext,
  useContext,
  type ComponentProps,
  type ReactNode,
} from "react";
import type { BarLink, LinkTo } from "./content/types.ts";
import { holdStill, smoothSectionLink } from "./kept-place.ts";
import { Mark } from "./marks.tsx";
import { isSignedIn } from "./signed-in.ts";

export const VIEW_EVENT = "console:view";

/** The last view asked for, in case the console was not loaded yet when it was. */
export const takeAskedView = () => {
  const { dataset } = document.documentElement;
  const view = dataset.askedView;
  delete dataset.askedView;
  return view;
};

/** "/signed-out" is what the server calls the homepage. Nobody sees that address. */
const HOME = ["/", "/home", "/signed-out"];
/** Whether this page is the homepage, so a "#section" is on it. */
export const useAtHome = () => HOME.includes(usePathname());

/**
 * Where a link leads from this page. A section of the homepage is "#features" there, and
 * "/#features" elsewhere.
 */
export const hrefFrom = (atHome: boolean, href: string) =>
  atHome || !href.startsWith("#") ? href : href === "#top" ? "/" : `/${href}`;

/** The public pages share one frame, so moving between them must not reload it. */
const PUBLIC =
  /^\/(?:docs|privacy|terms|support|blog\/topic\/[\w-]+|(?:blog|guides)(?:\/[\w-]+)?)?(?:#.*)?$/;

const Apart = createContext(false);

/**
 * Around an account form, whose links load the next page anew. Otherwise Next.js fetches "/"
 * ahead of time, as the homepage of a visitor, and shows that after signing in and not the
 * dashboard.
 */
export const LoadsAnew = ({ children }: { children: ReactNode }) => (
  <Apart value={true}>{children}</Apart>
);

/** Every link on a public page. Between public pages only the middle of the page changes. */
export function PublicLink({ href = "", ...props }: ComponentProps<"a">) {
  const apart = useContext(Apart);
  return PUBLIC.test(href) && !apart ? (
    <Link
      href={href}
      {...props}
      // For someone who is signed in, "/" is the dashboard, which is not in this frame.
      onNavigate={(event) => {
        if (!/^\/(?:#|$)/.test(href) || !isSignedIn()) return holdStill();
        event.preventDefault();
        location.assign(href);
      }}
    />
  ) : (
    <a
      href={href}
      {...props}
      onClick={(event) => {
        if (href.startsWith("#")) smoothSectionLink();
        props.onClick?.(event);
      }}
    />
  );
}

/** A link of the top bar, which the footer has too. It says so when it opens a new tab. */
export function SiteLink({
  to: { label, href, mark, newTab },
  marked = false,
  ...props
}: Omit<ComponentProps<"a">, "href" | "children"> & {
  to: BarLink;
  /** Whether its logo stands beside the word. */
  marked?: boolean;
}) {
  return (
    <PublicLink
      href={href}
      {...(newTab && { target: "_blank", rel: "noopener" })}
      {...props}
    >
      {marked && mark && <Mark id={mark} className="bar-mark" />}
      {label}
      {newTab && <span className="sr-only"> (opens in a new tab)</span>}
    </PublicLink>
  );
}

/** A page link that can also open a view of the console demo. */
export function ActionLink({
  to,
  className,
  current,
  children,
}: {
  to: Omit<LinkTo, "label">;
  className?: string;
  /** The page this link is on. */
  current?: boolean;
  children: ReactNode;
}) {
  const atHome = useAtHome();
  return (
    <PublicLink
      href={hrefFrom(atHome, to.href)}
      data-console-view={to.view}
      className={className}
      aria-current={current ? "page" : undefined}
      onClick={() => {
        if (!to.view) {
          delete document.documentElement.dataset.askedView;
          return;
        }
        document.documentElement.dataset.askedView = to.view;
        window.dispatchEvent(new CustomEvent(VIEW_EVENT, { detail: to.view }));
      }}
    >
      {children}
    </PublicLink>
  );
}
