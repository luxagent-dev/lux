import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

export function deploymentCommands(environment: string | undefined) {
  return [
    ["bun", ["run", "build"]] as const,
    ...(environment === "production"
      ? ([["bun", ["run", "migrate"]]] as const)
      : []),
  ];
}

export async function deploy(environment = process.env.VERCEL_ENV) {
  for (const [command, args] of deploymentCommands(environment)) {
    const code = await new Promise<number>((resolve, reject) => {
      const child = spawn(command, args, { stdio: "inherit" });
      child.once("error", reject);
      child.once("exit", (value) => resolve(value ?? 1));
    });
    if (code) process.exit(code);
  }
  if (
    environment === "production" &&
    process.env.LUX_BILLING_MODE === "prepaid"
  ) {
    const { configureBilling } = await import("./configure-billing.ts");
    await configureBilling();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await deploy();
