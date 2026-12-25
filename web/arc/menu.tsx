import type { ComponentProps, ReactNode } from "react";
import { Menu as Base } from "@cloudflare/kumo/primitives/menu";
import { CheckIcon } from "../icons.tsx";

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
        className="arc-positioner"
        align={align}
        side={side}
        sideOffset={6}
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
        <CheckIcon size={14} />
      </Base.RadioItemIndicator>
    </Base.RadioItem>
  );
}

export const Menu = Object.assign(Root, {
  Trigger: Base.Trigger,
  Content,
  Item,
  RadioGroup: Base.RadioGroup,
  RadioItem,
  Separator: () => <Base.Separator className="arc-separator" />,
});
