#!/usr/bin/env node
import { localCli, localCliError } from "../src/local-cli.ts";
process.exitCode = await localCli(process.argv.slice(2)).catch(localCliError);
