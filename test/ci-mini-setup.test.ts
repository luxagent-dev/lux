import { execFileSync } from "node:child_process";
import test from "node:test";

test(
  "the Linux runner keeps its service and account across setup runs",
  { skip: process.platform !== "linux" && "The runner guest uses GNU tools." },
  () => {
    execFileSync("python3", ["-B", "test/ci-mini-setup.py"], {
      timeout: 10_000,
    });
  },
);
