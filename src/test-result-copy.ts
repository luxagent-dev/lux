import type { Finding } from "./domain.ts";

// What a test showed about the bug, and what it showed about a fix. Every
// screen, message and issue uses these sentences, so the two stay apart.
const withReason = (sentence: string, reason?: string) => {
  const [first, ...rest] = (reason ?? "").split("\n");
  return {
    text: first ? `${sentence} ${first}` : sentence,
    details: rest.join("\n").trim(),
  };
};

export function reproductionResult({
  reproduction: result,
}: Pick<Finding, "reproduction">) {
  if (!result) return;
  return withReason(
    {
      reproduced: "A test reproduced this bug.",
      not_reproduced: "A test didn't reproduce this bug.",
      not_run: "Lux couldn't test this bug.",
    }[result.status],
    result.reason,
  );
}

export function fixTestResult({ fixTest: result }: Pick<Finding, "fixTest">) {
  if (!result) return;
  const draft = result.source === "draft";
  return withReason(
    {
      passes: draft
        ? "The test passes with the draft fix."
        : "The test passes on the newest code.",
      fails: draft
        ? "The draft fix doesn't pass."
        : "The test still fails on the newest code.",
      not_run: draft
        ? "Lux couldn't test the draft fix."
        : "Lux couldn't run the test on the newest code.",
    }[result.status],
    result.reason,
  );
}
