"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ComponentProps, ReactNode } from "react";
import type { LinkTo } from "./content/types.ts";
import { Icon } from "./icons.tsx";
import { holdStill } from "./kept-place.ts";
import { isSignedIn } from "./signed-in.ts";

export const VIEW_EVENT = "console:view";

/** The last view asked for, in case the console was not loaded yet when it was. */
let asked: string | undefined;
export const takeAskedView = () => {
  const view = asked;
  asked = undefined;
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
  /^\/(?:docs|pricing|privacy|terms|support|results|bugs|accuracy|guides(?:\/[\w-]+)?)?(?:#.*)?$/;

let smooth = 0;
/** Only the way to a section is smooth. Firefox would also smooth its own return to a place. */
function smoothly() {
  const root = document.documentElement;
  root.setAttribute("data-smooth", "");
  const done = () => root.removeAttribute("data-smooth");
  clearTimeout(smooth);
  smooth = window.setTimeout(done, 1600);
}

/** Every link on a public page. Between public pages only the middle of the page changes. */
export function PublicLink({ href = "", ...props }: ComponentProps<"a">) {
  return PUBLIC.test(href) ? (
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
        if (href.startsWith("#")) smoothly();
        props.onClick?.(event);
      }}
    />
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
      className={className}
      aria-current={current ? "page" : undefined}
      onClick={() => {
        asked = to.view;
        if (to.view)
          window.dispatchEvent(
            new CustomEvent(VIEW_EVENT, { detail: to.view }),
          );
      }}
    >
      {children}
    </PublicLink>
  );
}

/** The text link of a public page: bright words and an arrow. */
export function TextLink({ to }: { to: LinkTo }) {
  return (
    <ActionLink
      to={to}
      className="group inline-flex items-center gap-[0.3125rem] rounded text-[1.125rem] font-medium leading-[1.375rem] text-[#fcfcfa] transition-opacity active:opacity-70"
    >
      {to.label}
      <Icon
        name="out"
        className="size-[1.375rem] transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5"
      />
    </ActionLink>
  );
}
