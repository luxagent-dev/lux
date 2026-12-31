"use client";

import Link from "next/link";
import type { ComponentProps } from "react";
import { isPlain, useGo } from "./reading.ts";

/** A link inside the docs. The browser still opens it in a new tab with ⌘. */
export function DocsLink({
  href,
  onClick,
  ...props
}: Omit<ComponentProps<"a">, "href"> & { href: string }) {
  const go = useGo();
  if (!/^[/#]/.test(href))
    return <a href={href} onClick={onClick} {...props} />;
  return (
    <Link
      href={href}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented || !isPlain(event)) return;
        event.preventDefault();
        go(href);
      }}
      {...props}
    />
  );
}
