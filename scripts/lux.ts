#!/usr/bin/env node
import { localCli, localCliError } from "../src/local-cli.ts";
// Standalone runs use the operator’s provider, independently of hosted billing.
delete process.env.LUX_HOSTED_ANTHROPIC_API_KEY;
process.exitCode = await localCli(process.argv.slice(2)).catch(localCliError);
