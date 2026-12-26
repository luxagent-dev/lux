// Bun omits skipped suites and subtests from both console and JUnit reports.
// Record the skip when it is requested, while the test name is still known.
import test from "node:test";
import { relative } from "node:path";
import { afterAll, mock } from "bun:test";

// Fail after the file finishes so a test cannot catch and hide the skip.
const skips = [];
afterAll(() => {
  if (skips.length) throw new Error(skips.join("\n"));
});

function skipped(name) {
  const message = `Skipped release test in ${relative(process.cwd(), Bun.main)}: ${name}`;
  skips.push(message);
}

function guard(register) {
  return function (...args) {
    const name = typeof args[0] === "string" ? args[0] : args.at(-1)?.name;
    const options = typeof args[0] === "string" ? args[1] : args[0];
    if (options?.skip) return skipped(name);
    return register.apply(this, args);
  };
}

const describe = Object.assign(guard(test.describe), test.describe, {
  skip: skipped,
});
test.describe = test.suite = describe;
mock.module("node:test", () => ({ ...test, default: test }));
test.beforeEach((context) => {
  context.test = guard(context.test);
  context.describe = guard(context.describe);
  const skip = context.skip.bind(context);
  context.skip = (reason) => {
    skipped(context.fullName);
    return skip(reason);
  };
});
