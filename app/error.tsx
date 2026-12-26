"use client";

import { Suspense, lazy, useEffect } from "react";
import { reportBrowserError } from "../web/browser-diagnostics.ts";

// This boundary is part of every route, including the homepage. Load the
// failure view only when a page fails, so Kumo and the icon set stay out of
// pages that never need them.
const ViewFailure = lazy(() =>
  import("../web/deferred.tsx").then(
    ({ ViewFailure }) => ({ default: ViewFailure }),
    () => ({ default: PlainFailure }),
  ),
);

function PlainFailure() {
  return (
    <p role="alert">
      Could not load this view.{" "}
      {/* design-system: native button: shown when the Kumo failure view cannot load */}
      <button type="button" onClick={() => window.location.reload()}>
        Reload
      </button>
    </p>
  );
}

export default function PageError({ error }: { error: Error }) {
  useEffect(() => reportBrowserError(error, "render"), [error]);
  return (
    <Suspense fallback={<PlainFailure />}>
      <ViewFailure />
    </Suspense>
  );
}
