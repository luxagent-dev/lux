"use client";

import { useState, type ReactNode } from "react";

// Setting the session cookie renders the page again with a now-used link.
// Keep the saving form until navigation. A fresh visit checks the link anew.
export function ResetView({ children }: { children: ReactNode }) {
  const [initial] = useState(children);
  return initial;
}
