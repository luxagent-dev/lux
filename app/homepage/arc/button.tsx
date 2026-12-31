import type { ComponentProps } from "react";
import { Button as ArcButton } from "../../../web/arc/button.tsx";
import { spinner } from "../account-look.ts";

/**
 * The dashboard's Arc button, without its look: every caller passes one from
 * account-look.ts.
 */
export function Button({
  className,
  ...props
}: Pick<
  ComponentProps<typeof ArcButton>,
  "loading" | "disabled" | "type" | "name" | "value" | "onClick" | "children"
> & { className: string }) {
  return (
    <ArcButton
      {...props}
      look={className}
      spinner={<span className={spinner} aria-hidden="true" />}
    />
  );
}
