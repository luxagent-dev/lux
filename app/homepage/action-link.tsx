"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ComponentProps, ReactNode } from "react";
import type { LinkTo } from "./content/types.ts";
import { Icon } from "./icons.tsx";

export const VIEW_EVENT = "console:view";

/** The last view asked for, in case the console was not loaded yet when it was. */
let asked: string | undefined;
export const takeAskedView = () => {
  const view = asked;
  asked = undefined;
  return view;
};

/** The homepage has two addresses. "/signed-out" is what the server calls "/". */
const HOME = ["/", "/home", "/signed-out"];
/** Whether this page is the homepage, so a "#section" is on it. */
export const useAtHome = () => HOME.includes(usePathname());

/**
 * Where a link leads from this page. A section of the homepage is "#features" there, and
 * "/home#features" elsewhere: "/" opens the workspace for someone who is signed in.
 */
export const hrefFrom = (atHome: boolean, href: string) =>
  atHome || !href.startsWith("#")
    ? href
    : href === "#top"
      ? "/home"
      : `/home${href}`;

/** The public pages share one frame, so moving between them must not reload it. */
const PUBLIC =
  /^\/(?:home|docs|pricing|privacy|terms|support|results|bugs|accuracy|guides\/[\w-]+)?(?:#.*)?$/;

/** Every link on a public page. Between public pages only the middle of the page changes. */
export function PublicLink({ href = "", ...props }: ComponentProps<"a">) {
  return PUBLIC.test(href) && href !== "/" ? (
    <Link href={href} {...props} />
  ) : (
    <a href={href} {...props} />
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
