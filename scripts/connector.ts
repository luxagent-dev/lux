// Runs a private connector from a source checkout. The published lux command
// runs the same thing as `lux connector`.
import { connectorCommand } from "../src/connector-command.ts";

process.exitCode = await connectorCommand(process.argv.slice(2));
