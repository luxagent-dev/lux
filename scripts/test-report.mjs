import { relative, resolve } from "node:path";

// Node emits one outer completion per isolated file, including import/setup time.
// Node 24.19 omits entryFile on inner cases, so identify the outer file by
// its path as well. Newer runtimes also expose entryFile on inner cases.
export default async function* durations(source) {
  const files = [];
  for await (const event of source) {
    const data = event.data;
    if (
      event.type === "test:complete" &&
      data.file &&
      resolve(data.name) === resolve(data.file) &&
      !data.entryFile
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
      { sourceSha: process.env.GITHUB_SHA || null, files },
      null,
      2,
    ) + "\n"
  );
}
