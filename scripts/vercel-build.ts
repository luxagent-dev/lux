import { removePublisherSettings } from "../src/publisher-environment.ts";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

export function deploymentCommands(
  environment: string | undefined,
  prebuild = false,
) {
  return [
    ["bun", ["run", "build"]] as const,
    ...(environment === "production" && !prebuild
      ? ([["bun", ["run", "migrate"]]] as const)
      : []),
  ];
}

export async function deploy(environment = process.env.VERCEL_ENV) {
  for (const [command, args] of deploymentCommands(
    environment,
    process.env.LUX_CI_PREBUILD === "true",
  )) {
    const code = await new Promise<number>((resolve, reject) => {
      const child = spawn(command, args, {
        stdio: "inherit",
        env: removePublisherSettings({ ...process.env }),
      });
      child.once("error", reject);
      child.once("exit", (value) => resolve(value ?? 1));
    });
    if (code) process.exit(code);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await deploy();
