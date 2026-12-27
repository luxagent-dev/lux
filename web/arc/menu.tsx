import type { ComponentProps, ReactNode } from "react";
import { Menu as Base } from "@cloudflare/kumo/primitives/menu";
import { CheckIcon, NextIcon } from "../icons.tsx";

// Adapted from Arc (web/arc/LICENSE) on the menu Lux already ships, which owns
// focus, typeahead and dismissal.
function Root(props: ComponentProps<typeof Base.Root>) {
  return <Base.Root {...props} />;
}

function Content({
  className,
  align = "start",
  side = "bottom",
  children,
}: {
  className?: string;
  align?: "start" | "center" | "end";
  side?: "top" | "bottom";
  children: ReactNode;
}) {
  return (
    <Base.Portal>
      <Base.Positioner
        positionMethod="fixed"
        className="arc-positioner"
        align={align}
        side={side}
        sideOffset={4}
        collisionPadding={8}
      >
        <Base.Popup
          className={className ? `arc-menu ${className}` : "arc-menu"}
        >
          {children}
        </Base.Popup>
      </Base.Positioner>
    </Base.Portal>
  );
}

function Item({
  icon,
  children,
  ...props
}: ComponentProps<typeof Base.Item> & { icon?: ReactNode }) {
  return (
    <Base.Item {...props} className="arc-item">
      {icon}
      {children}
    </Base.Item>
  );
}

function RadioItem({
  icon,
  children,
  ...props
}: ComponentProps<typeof Base.RadioItem> & { icon?: ReactNode }) {
  return (
    <Base.RadioItem closeOnClick {...props} className="arc-item">
      {icon}
      {children}
      <Base.RadioItemIndicator className="arc-indicator" keepMounted>
        <CheckIcon />
      </Base.RadioItemIndicator>
    </Base.RadioItem>
  );
}

/** On or off. The menu stays open, so several can be set in one visit. */
function CheckItem({
  icon,
  children,
  ...props
}: ComponentProps<typeof Base.CheckboxItem> & { icon?: ReactNode }) {
  return (
    <Base.CheckboxItem {...props} className="arc-item">
      {icon}
      {children}
      <Base.CheckboxItemIndicator className="arc-indicator" keepMounted>
        <CheckIcon />
      </Base.CheckboxItemIndicator>
    </Base.CheckboxItem>
  );
}

/** A named set of choices that opens beside its menu. */
function Sub({
  label,
  value,
  icon,
  children,
}: {
  label: string;
  /** What is chosen now, shown quietly beside the name. */
  value?: string;
  icon?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Base.SubmenuRoot>
      <Base.SubmenuTrigger className="arc-item">
        {icon}
        {label}
        <span className="arc-item-value">{value}</span>
        <NextIcon size={14} />
      </Base.SubmenuTrigger>
      <Base.Portal>
        <Base.Positioner
          positionMethod="fixed"
          className="arc-positioner"
          align="start"
          alignOffset={-5}
          sideOffset={2}
          collisionPadding={8}
        >
          <Base.Popup className="arc-menu">{children}</Base.Popup>
        </Base.Positioner>
      </Base.Portal>
    </Base.SubmenuRoot>
  );
}

function Label({ children }: { children: ReactNode }) {
  return (
    <Base.GroupLabel className="arc-menu-label">{children}</Base.GroupLabel>
  );
}

export const Menu = Object.assign(Root, {
  Trigger: Base.Trigger,
  Content,
  Item,
  RadioGroup: Base.RadioGroup,
  RadioItem,
  CheckItem,
  Group: Base.Group,
  Label,
  Sub,
  Separator: () => <Base.Separator className="arc-separator" />,
});
