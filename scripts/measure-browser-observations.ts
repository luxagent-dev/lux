// Offline comparison of the model-facing text in a saved Lux trace export.
import { readFile } from "node:fs/promises";
import { compactBrowserEvidence } from "../src/browser-observation.ts";
const path = process.argv[2];
if (!path) throw new Error("Supply a saved Lux trace JSON file.");
const trace = JSON.parse(await readFile(path, "utf8"));
const cases: { action: string; originalChars: number; compactChars: number }[] =
  [];
let skipped = 0;
for (const resource of trace.resourceSpans || [])
  for (const scope of resource.scopeSpans || [])
    for (const span of scope.spans || []) {
      if (span.name !== "agent tool result") continue;
      for (const event of span.events || [])
        for (const attribute of event.attributes || []) {
          let original: string, evidence;
          try {
            const record = JSON.parse(attribute.value.stringValue);
            const result = JSON.parse(record.output);
            original = result.content
              .filter((c: { type: string }) => c.type === "text")
              .map((c: { text: string }) => c.text)
              .join("");
            const mcp = JSON.parse(original);
            evidence = JSON.parse(
              mcp.content
                .filter((c: { type: string }) => c.type === "text")
                .map((c: { text: string }) => c.text)
                .join(""),
            );
          } catch {
            skipped++;
            continue;
          }
          if (evidence.kind !== "browser") continue;
          cases.push({
            action: evidence.action.action,
            originalChars: original.length,
            compactChars: JSON.stringify(compactBrowserEvidence(evidence))
              .length,
          });
        }
    }
if (!cases.length)
  throw new Error("No complete browser results found in the trace.");
const originalChars = cases.reduce((sum, item) => sum + item.originalChars, 0);
const compactChars = cases.reduce((sum, item) => sum + item.compactChars, 0);
console.log(
  JSON.stringify(
    {
      measurement:
        "Offline replay of complete captured browser results; model-facing text characters, not tokens or billed cost",
      cases,
      skipped,
      originalChars,
      compactChars,
      reductionPercent: 100 * (1 - compactChars / originalChars),
    },
    null,
    2,
  ),
);
