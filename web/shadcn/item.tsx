// Adapted from shadcn/ui Base Nova Item (MIT, see LICENSE).
// https://ui.shadcn.com/r/styles/base-nova/item.json
// SettingsRow owns the button. Use phrasing content inside it and Lux tokens
// in workspace.css so project names can wrap without line clamps.
import type * as React from "react";

export function ItemContent(props: React.ComponentProps<"span">) {
  return <span data-slot="item-content" {...props} />;
}

export function ItemTitle(props: React.ComponentProps<"span">) {
  return <span data-slot="item-title" {...props} />;
}

export function ItemDescription(props: React.ComponentProps<"span">) {
  return <span data-slot="item-description" {...props} />;
}
