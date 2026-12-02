import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Dashboard } from "./app.tsx";
import { DeferredContent } from "./deferred.tsx";
import { startBrowserDiagnostics } from "./browser-diagnostics.ts";

startBrowserDiagnostics();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <DeferredContent suspend={false}>
      <Dashboard />
    </DeferredContent>
  </StrictMode>,
);
