import type { ReactNode } from "react";
import { look } from "./homepage/account-look.ts";

/** The heading of an account page. It can hold a name of any length. */
export function AccountTitle({
  id,
  children,
}: {
  id?: string;
  children: ReactNode;
}) {
  return (
    <h1 id={id} className={`${look.title} ${look.anyLength}`}>
      {children}
    </h1>
  );
}
