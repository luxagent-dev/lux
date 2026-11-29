#!/usr/bin/env node
import { remoteCli } from "../src/remote-cli.mjs";
remoteCli().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
