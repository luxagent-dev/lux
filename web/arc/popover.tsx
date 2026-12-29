import type { ComponentProps, KeyboardEvent, ReactNode } from "react";
import { Popover as Base } from "@cloudflare/kumo/primitives/popover";
import { containTabFocus } from "../ui.tsx";

// The menu's panel (web/arc/menu.tsx) for fields. On a phone it is a sheet at
// the bottom of the screen.
function Root(props: ComponentProps<typeof Base.Root>) {
  return <Base.Root modal="trap-focus" {...props} />;
}

function Content({
  label,
  wide = false,
  children,
}: {
  label: string;
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <Base.Portal>
      <Base.Positioner
        positionMethod="fixed"
        className="arc-positioner arc-popover-positioner"
        align="start"
        side="bottom"
        sideOffset={4}
        collisionPadding={8}
        // A panel that grows stays under its row and scrolls.
        collisionAvoidance={{ fallbackAxisSide: "none" }}
      >
        <Base.Popup
          aria-label={label}
          className={
            wide
              ? "arc-menu arc-popover arc-popover-wide"
              : "arc-menu arc-popover"
          }
          onKeyDown={(event: KeyboardEvent<HTMLElement>) => {
            containTabFocus(event);
          }}
        >
          {children}
        </Base.Popup>
      </Base.Positioner>
    </Base.Portal>
  );
}

export const Popover = Object.assign(Root, {
  Trigger: Base.Trigger,
  Content,
  Close: Base.Close,
});
