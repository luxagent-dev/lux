"use client";

import { useEffect } from "react";
import { ViewFailure } from "../web/deferred.tsx";
import { reportBrowserError } from "../web/browser-diagnostics.ts";

export default function PageError({ error }: { error: Error }) {
  useEffect(() => reportBrowserError(error, "render"), [error]);
  return <ViewFailure />;
}
