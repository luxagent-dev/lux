import { checkedSourceSha } from "./checked-source.mjs";
import { relative } from "node:path";

// Node emits one outer completion per isolated file, including import/setup time.
// Inner test cases carry entryFile and are deliberately not counted twice.
export default async function* durations(source) {
  const files = [];
  for await (const event of source) {
    const data = event.data;
    if (
      event.type === "test:complete" &&
      data.file &&
      !data.entryFile &&
      (data.name === relative(process.cwd(), data.file) ||
        data.name === data.file)
    ) {
      files.push({
        file: relative(process.cwd(), data.file),
        elapsedMs: data.details.duration_ms,
        passed: data.details.passed,
      });
    }
  }
  yield (
    JSON.stringify(
      {
        sourceSha: checkedSourceSha(),
        workflowSha: process.env.GITHUB_SHA || null,
        files,
      },
      null,
      2,
    ) + "\n"
  );
}
