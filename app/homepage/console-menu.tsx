"use client";

import * as Dropdown from "@radix-ui/react-dropdown-menu";
import type { ReactNode } from "react";
import { Readout } from "../../web/uiarc/animated-counter/animated-counter";
import { Icon, type IconName } from "./icons.tsx";

/** Menus open inside the page's root element, the only place its styles apply. */
const landing = () =>
  typeof document === "undefined"
    ? null
    : document.querySelector<HTMLElement>(".landing");

/* The one menu of the console. Everything that opens a list of choices uses it. */

const item =
  "flex h-[2.125rem] cursor-pointer select-none items-center gap-[0.625rem] whitespace-nowrap rounded-[0.375rem] px-2 text-[#c4c4c2] outline-none data-[highlighted]:bg-white/[0.07] data-[highlighted]:text-white max-lg:h-11";

export function Menu({
  trigger,
  label,
  align = "end",
  side,
  keepFocus = true,
  className = "",
  children,
}: {
  /** A single button. */
  trigger: ReactNode;
  label: string;
  align?: "start" | "end";
  side?: "top" | "bottom";
  /** Whether focus goes back to the button when the menu closes. */
  keepFocus?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Dropdown.Root modal={false}>
      <Dropdown.Trigger asChild>{trigger}</Dropdown.Trigger>
      <Dropdown.Portal container={landing()}>
        <Dropdown.Content
          aria-label={label}
          align={align}
          side={side}
          sideOffset={4}
          collisionPadding={8}
          loop
          onCloseAutoFocus={(e) => !keepFocus && e.preventDefault()}
          className={`menu z-50 max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-y-auto rounded-[0.5rem] border border-white/[0.1] bg-[#171717] p-1 font-ui text-[max(0.8125rem,13px)] shadow-[0_0.75rem_2rem_rgb(0_0_0/0.45)] max-lg:text-[0.9375rem] ${className}`}
        >
          {children}
        </Dropdown.Content>
      </Dropdown.Portal>
    </Dropdown.Root>
  );
}

export function Submenu({
  label,
  className = "",
  children,
}: {
  label: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Dropdown.Sub>
      <Dropdown.SubTrigger className={`${item} ${className}`}>
        {label}
        <Icon name="chevron" className="ml-auto size-4 text-[#858585]" />
      </Dropdown.SubTrigger>
      <Dropdown.Portal container={landing()}>
        <Dropdown.SubContent
          collisionPadding={8}
          sideOffset={4}
          className="menu z-50 rounded-[0.5rem] border border-white/[0.1] bg-[#171717] p-1 font-ui text-[max(0.8125rem,13px)] shadow-[0_0.75rem_2rem_rgb(0_0_0/0.45)] max-lg:text-[0.9375rem]"
        >
          {children}
        </Dropdown.SubContent>
      </Dropdown.Portal>
    </Dropdown.Sub>
  );
}

function Tick() {
  return (
    <span className="ml-auto flex w-6 justify-end text-white">
      <Dropdown.ItemIndicator>
        <Icon name="check" className="size-4" stroke={2} />
      </Dropdown.ItemIndicator>
    </span>
  );
}

export function MenuItem({
  icon,
  onSelect,
  className = "",
  children,
}: {
  icon?: IconName;
  onSelect: () => void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Dropdown.Item onSelect={onSelect} className={`${item} ${className}`}>
      {icon && <Icon name={icon} className="size-4 shrink-0 text-[#9a9a98]" />}
      {children}
    </Dropdown.Item>
  );
}

export type Choice = {
  value: string;
  name: string;
  icon?: IconName;
  count?: number;
};

/** One of several. */
export function MenuChoices({
  value,
  choices,
  onChange,
}: {
  value: string;
  choices: Choice[];
  onChange: (value: string) => void;
}) {
  return (
    <Dropdown.RadioGroup value={value} onValueChange={onChange}>
      {choices.map((c) => (
        <Dropdown.RadioItem
          key={c.value}
          value={c.value}
          textValue={c.name}
          className={item}
        >
          {c.icon && (
            <Icon name={c.icon} className="size-4 shrink-0 text-[#9a9a98]" />
          )}
          {c.name}
          {c.count !== undefined && (
            <span className="tabular-nums text-[#858585]">
              <Readout value={c.count} />
            </span>
          )}
          <Tick />
        </Dropdown.RadioItem>
      ))}
    </Dropdown.RadioGroup>
  );
}

/** Any number of several. The menu stays open while choosing. */
export function MenuChecks({
  name,
  options,
  picked,
  onPick,
}: {
  name: string;
  options: string[];
  picked: string[];
  onPick: (option: string) => void;
}) {
  return (
    <Dropdown.Group aria-label={name}>
      <Dropdown.Label className="px-2 pb-1 pt-[0.375rem] text-[#858585]">
        {name}
      </Dropdown.Label>
      {options.map((o) => (
        <Dropdown.CheckboxItem
          key={o}
          checked={picked.includes(o)}
          onCheckedChange={() => onPick(o)}
          onSelect={(e) => e.preventDefault()}
          className={item}
        >
          {o}
          <Tick />
        </Dropdown.CheckboxItem>
      ))}
    </Dropdown.Group>
  );
}

export function MenuLine() {
  return <Dropdown.Separator className="mx-1 my-1 h-px bg-white/[0.07]" />;
}
