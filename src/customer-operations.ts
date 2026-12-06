import { customerGuide } from "./customer-guide.ts";

type Operation = (typeof customerGuide.operations)[number];
let patterns: { operation: Operation; pattern: RegExp }[] | undefined;

// Finds the published operation a request path names, if any.
export function customerOperation(method: string, rawPath: string) {
  patterns ??= customerGuide.operations.map((operation) => ({
    operation,
    pattern: new RegExp(
      "^" +
        operation[1]!
          .split("/")
          .map((segment) =>
            /^\{\w+\}$/.test(segment)
              ? "[^/]+"
              : segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
          )
          .join("/") +
        "$",
    ),
  }));
  const path = rawPath
    .replace(/^\/api(?:\/v1)?(?=\/|$)/, "")
    .replace(/\/$/, "");
  return patterns.find(
    (entry) => entry.operation[0] === method && entry.pattern.test(path),
  )?.operation;
}
