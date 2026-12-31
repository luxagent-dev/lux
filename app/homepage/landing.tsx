import type { ReactNode } from "react";
import "./landing.css";
import { typefaces } from "./fonts/typefaces.ts";

/** The root of every public page. Its styles apply only inside it. */
export function Landing({ children }: { children: ReactNode }) {
  return <div className={`landing ${typefaces}`}>{children}</div>;
}
