// This preview uses the saved dummy data from the trace browser check.
import { createRoot } from "react-dom/client";
import { TraceView } from "../web/trace.tsx";
import type { Detail, RequestFn } from "../web/model.ts";

const detail: Detail = await (
  await fetch("/detail.json", { cache: "no-store" })
).json();
const request: RequestFn = async <T,>(path: string) => {
  const id = path.match(/^\/api\/evidence\/([a-f0-9-]+)$/)?.[1];
  if (!id) throw new Error("This preview only has saved trace data.");
  const response = await fetch(`/evidence/${id}.json`, { cache: "no-store" });
  if (!response.ok) throw new Error("Trace details could not be loaded.");
  return response.json() as Promise<T>;
};

createRoot(document.getElementById("root")!).render(
  <main style={{ maxWidth: 1180, margin: "0 auto", padding: 24 }}>
    <h1>Documentation check</h1>
    <p style={{ margin: "8px 0 24px", color: "var(--color-subtle)" }}>
      Preview with dummy data
    </p>
    <TraceView detail={detail} request={request} />
  </main>,
);
