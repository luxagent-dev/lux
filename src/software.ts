import { executionSignal } from "./execution-scope.ts";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { ensure } from "./domain.ts";
import type { SoftwarePlan } from "./software-plan.ts";
import { allowedSoftwareCommand, softwareSecretName } from "./software-plan.ts";

const MAX_OUTPUT = 30_000;

export async function execute(
  file: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs?: number,
) {
  const signal = executionSignal();
  signal?.throwIfAborted();
  return new Promise<{ code: number; output: string }>((resolve, reject) => {
    const child = spawn(file, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      detached: true,
    });
    let output = "";
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }
    };
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
    const timer =
      timeoutMs === undefined ? undefined : setTimeout(stop, timeoutMs);
    const collect = (data: Buffer) => {
      output += data.toString("utf8");
      if (Buffer.byteLength(output) > MAX_OUTPUT) stop();
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.once("error", (error) => {
      signal?.removeEventListener("abort", stop);
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      signal?.removeEventListener("abort", stop);
      clearTimeout(timer);
      if (signal?.aborted)
        reject(
          signal.reason instanceof Error
            ? signal.reason
            : new Error("Command was cancelled."),
        );
      else if (stopped)
        reject(
          new Error("Command exceeded its output limit or explicit deadline."),
        );
      else resolve({ code: code ?? -1, output });
    });
  });
}

type Workspace = {
  root: string;
  installed: boolean;
  configured: Set<string>;
};

export class SoftwareComputer {
  private workspaces = new Map<string, Workspace>();

  private async workspace(runId: string) {
    let workspace = this.workspaces.get(runId);
    if (!workspace) {
      workspace = {
        root: await realpath(await mkdtemp(join(tmpdir(), "lux-software-"))),
        installed: false,
        configured: new Set(),
      };
      this.workspaces.set(runId, workspace);
    }
    return workspace;
  }

  private async executable(workspace: Workspace, program: string) {
    const bin = join(workspace.root, "node_modules", ".bin", program);
    const resolved = await realpath(bin).catch(() => "");
    ensure(
      resolved.startsWith(workspace.root + sep),
      "The command is not from an approved installed package.",
      403,
    );
    return bin;
  }

  private environment(
    workspace: Workspace,
    context: string,
  ): NodeJS.ProcessEnv {
    const root = join(workspace.root, context);
    return {
      NODE_ENV: "production",
      PATH: `${join(workspace.root, "node_modules", ".bin")}:${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
      LANG: "C.UTF-8",
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_DATA_HOME: join(root, "data"),
      XDG_CACHE_HOME: join(root, "cache"),
      npm_config_cache: join(workspace.root, "npm-cache"),
      npm_config_update_notifier: "false",
      CI: "1",
    };
  }

  async run(
    runId: string,
    context: string,
    plan: SoftwarePlan,
    program: string,
    args: string[],
  ) {
    ensure(
      allowedSoftwareCommand(plan, program, args),
      "Command is outside the approved software plan.",
      403,
    );
    const workspace = await this.workspace(runId);
    const env = this.environment(workspace, context);
    await mkdir(env.XDG_CONFIG_HOME!, { recursive: true });
    await mkdir(env.XDG_DATA_HOME!, { recursive: true });
    await mkdir(env.XDG_CACHE_HOME!, { recursive: true });
    if (!workspace.installed) {
      const specs = plan.packages.map((item) => `${item.name}@${item.version}`);
      const install = await execute(
        join(dirname(process.execPath), "npm"),
        [
          "install",
          "--prefix",
          workspace.root,
          "--ignore-scripts",
          "--no-audit",
          "--no-fund",
          "--omit=dev",
          "--package-lock=false",
          ...specs,
        ],
        workspace.root,
        env,
      );
      ensure(install.code === 0, "Approved software could not be installed.");
      workspace.installed = true;
    }
    if (!workspace.configured.has(context)) {
      for (const step of plan.setup) {
        const file = await this.executable(workspace, step.program);
        const result = await execute(file, step.args, workspace.root, env);
        ensure(result.code === 0, "Approved software setup failed.");
      }
      workspace.configured.add(context);
    }
    const file = await this.executable(workspace, program);
    const credentials = Object.fromEntries(
      plan.credentials.map(({ variable }) => {
        const value = process.env[softwareSecretName(variable)];
        ensure(value, `The saved ${variable} credential is missing.`);
        return [variable, value];
      }),
    );
    return execute(file, args, workspace.root, { ...env, ...credentials });
  }

  async closeRun(runId: string) {
    const workspace = this.workspaces.get(runId);
    if (!workspace) return;
    this.workspaces.delete(runId);
    await rm(workspace.root, { recursive: true, force: true });
  }

  async close() {
    const releases = await Promise.allSettled(
      [...this.workspaces.keys()].map((id) => this.closeRun(id)),
    );
    const failures = releases.filter((result) => result.status === "rejected");
    if (failures.length)
      throw new AggregateError(
        failures.map((result) => result.reason),
        "Software cleanup failed.",
      );
  }
}
