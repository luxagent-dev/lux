"use client";

import { useState } from "react";
import { PublicLink } from "../action-link.tsx";
import { Icon } from "../icons.tsx";

/** The sections of a post, in a box that folds. It is open from the start, and without JavaScript. */
export function Contents({
  links,
}: {
  links: { id: string; title: string }[];
}) {
  const [open, setOpen] = useState(true);
  return (
    <nav
      aria-label="Table of contents"
      className="mt-[45px] rounded-[4px] border border-line-strong bg-card text-[14px] font-medium leading-[21px]"
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls="post-contents"
        onClick={() => setOpen(!open)}
        // Open, its line is as far from the first link as the links are from each other.
        className={`flex w-full cursor-pointer items-center justify-between rounded-[4px] px-[15px] pt-[15px] text-left text-[#858585] ${open ? "pb-[2px]" : "pb-[15px]"}`}
      >
        Table of contents
        <Icon
          name="chevron"
          className={`size-[16px] transition-transform duration-200 ${open ? "-rotate-90" : "rotate-90"}`}
        />
      </button>
      <ul id="post-contents" hidden={!open} className="px-[15px] pb-[13px]">
        {links.map(({ id, title }) => (
          <li key={id}>
            <PublicLink
              href={`#${id}`}
              className="block rounded-[0.25rem] py-[2px] text-[#ededeb] transition-colors hover:text-[#858585]"
            >
              {title}
            </PublicLink>
          </li>
        ))}
      </ul>
    </nav>
  );
}
