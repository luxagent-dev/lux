"use client";

import type { ReactNode } from "react";
import type { LinkTo } from "./content/types.ts";

export const VIEW_EVENT = "console:view";

/** The last view asked for, in case the console was not loaded yet when it was. */
let asked: string | undefined;
export const takeAskedView = () => {
  const view = asked;
  asked = undefined;
  return view;
};

/** A page link that can also open a view of the console demo. */
export function ActionLink({
  to,
  className,
  children,
}: {
  to: Omit<LinkTo, "label">;
  className?: string;
  children: ReactNode;
}) {
  return (
    <a
      href={to.href}
      className={className}
      onClick={() => {
        asked = to.view;
        if (to.view)
          window.dispatchEvent(
            new CustomEvent(VIEW_EVENT, { detail: to.view }),
          );
      }}
    >
      {children}
    </a>
  );
}
