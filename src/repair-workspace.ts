import { execute as executeIsolated } from "./software.ts";
import { executionSignal } from "./execution-scope.ts";
import { spawn } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  readdir,
  lstat,
  rm,
  copyFile,
} from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join, dirname, sep, resolve } from "node:path";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { ensure } from "./domain.ts";
import {
  regressionPath,
  repairEvidencePath,
  repairFilePath,
  repairSubmissionSchema,
  repairWorkspaceConfig,
} from "./repair-plan.ts";
import type {
  RepairSubmission,
  RepairPayload,
  RepairWorkspaceConfig,
} from "./repair-plan.ts";

type Command = { code: number; output: string };
const environment = () => ({
  NODE_ENV: "development" as const,
  PATH: process.env.PATH,
  LANG: "C.UTF-8",
  CI: "1",
  NEXT_TELEMETRY_DISABLED: "1",
  PLAYWRIGHT_BROWSERS_PATH:
    process.env.PLAYWRIGHT_BROWSERS_PATH ||
    join(
      homedir(),
      process.platform === "darwin"
        ? "Library/Caches/ms-playwright"
        : ".cache/ms-playwright",
    ),
});
// Install with the package manager that the repository's lockfile names.
const installers: [lockfile: string, program: string, args: string[]][] = [
  [
    "package-lock.json",
    "npm",
    ["ci", "--ignore-scripts", "--no-audit", "--no-fund"],
  ],
  [
    "npm-shrinkwrap.json",
    "npm",
    ["ci", "--ignore-scripts", "--no-audit", "--no-fund"],
  ],
  [
    "pnpm-lock.yaml",
    "corepack",
    ["pnpm", "install", "--frozen-lockfile", "--ignore-scripts"],
  ],
];
function stop(child: ReturnType<typeof spawn>) {
  if (child.pid)
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
}
async function execute(
  root: string,
  program: string,
  args: string[],
  env: Record<string, string | undefined> = {},
  timeout = 120000,
): Promise<Command> {
  return executeIsolated(
    program,
    args,
    root,
    { ...environment(), ...env },
    timeout,
  );
}
export class RepairWorkspace {
  root = "";
  private owned = false;
  private ready = false;
  private baseline = false;
  private checked = "";
  private checkHash = "";
  private checks: ({ name: string } & Command)[] = [];
  private server?: ReturnType<typeof spawn>;
  private media = "";
  private captureIndex = 0;
  private plan: {
    id: string;
    repository: string;
    baseSha: string;
    startSha: string;
  };
  private config: RepairWorkspaceConfig;
  constructor(
    plan: {
      id: string;
      repository: string;
      baseSha: string;
      startSha: string;
      workspace?: Partial<RepairWorkspaceConfig>;
    },
    fixtureRoot?: string,
  ) {
    this.plan = plan;
    this.config = repairWorkspaceConfig(plan.workspace);
    if (fixtureRoot) this.root = fixtureRoot;
  }
  private async prepare() {
    if (this.ready) return;
    if (!this.root) {
      ensure(
        /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(this.plan.repository),
        "Unsupported repair repository.",
      );
      this.root = await mkdtemp(join(tmpdir(), "lux-repair-"));
      this.owned = true;
      await this.command("git", [
        "clone",
        "--filter=blob:none",
        "--no-checkout",
        "--depth=1",
        `https://github.com/${this.plan.repository}.git`,
        ".",
      ]);
      await this.command("git", [
        "fetch",
        "--depth=1",
        "origin",
        this.plan.startSha,
      ]);
      if (this.plan.baseSha !== this.plan.startSha)
        await this.command("git", [
          "fetch",
          "--depth=1",
          "origin",
          this.plan.baseSha,
        ]);
      await this.command("git", ["checkout", "--detach", this.plan.startSha]);
    }
    this.media = await mkdtemp(join(tmpdir(), "lux-repair-media-"));
    const files = await readdir(this.root);
    const installer = installers.find(([lockfile]) => files.includes(lockfile));
    ensure(
      installer,
      "Draft fixes need a committed package-lock.json, npm-shrinkwrap.json, or pnpm-lock.yaml.",
      409,
    );
    await this.command(installer[1], installer[2]);
    this.ready = true;
  }
  private async command(
    program: string,
    args: string[],
    env?: Record<string, string | undefined>,
  ) {
    const r = await execute(this.root, program, args, env);
    ensure(
      r.code === 0,
      `${program} ${args[0]} failed: ${r.output.slice(-2000)}`,
    );
    return r;
  }
  private async path(path: string, writing = false) {
    ensure(
      !path.startsWith("/") &&
        !path
          .split("/")
          .some((p) => p === ".." || p === "." || !p || p.startsWith(".")) &&
        // oxlint-disable-next-line no-control-regex -- Reject control characters in untrusted paths or commands.
        !/[\\\u0000-\u001f]/.test(path),
      "Invalid repair path.",
    );
    if (writing) repairFilePath(path, this.config.sourcePaths);
    const target = resolve(this.root, path);
    let current = this.root;
    for (const part of path.split("/")) {
      current = join(current, part);
      const stat = await lstat(current).catch(() => null);
      ensure(!stat?.isSymbolicLink(), "Repair paths cannot use links.");
    }
    ensure(
      target.startsWith(resolve(this.root) + sep),
      "Path is outside the repository.",
    );
    return target;
  }
  async read(path: string, startLine = 1) {
    await this.prepare();
    if (path === "")
      return (await readdir(this.root)).filter(
        (p) => !p.startsWith(".") && p !== "node_modules",
      );
    const file = await this.path(path);
    const stat = await lstat(file);
    if (stat.isDirectory())
      return (await readdir(file)).filter(
        (p) => !p.startsWith(".") && p !== "node_modules",
      );
    ensure(stat.size <= 200000, "File is too large.");
    const lines = (await readFile(file, "utf8")).split("\n");
    return {
      startLine,
      totalLines: lines.length,
      text: lines.slice(startLine - 1, startLine + 199).join("\n"),
    };
  }
  async write(path: string, content: string, oldText?: string) {
    await this.prepare();
    const file = await this.path(path, true);
    if (path === regressionPath)
      ensure(
        !this.baseline,
        "The regression check is frozen and must stay unchanged.",
      );
    else
      ensure(this.baseline, "Record a failing baseline before source changes.");
    await mkdir(dirname(file), { recursive: true });
    if (oldText !== undefined) {
      const existing = await readFile(file, "utf8");
      ensure(
        existing.split(oldText).length === 2,
        "The old text must match one exact passage.",
      );
      content = existing.replace(oldText, () => content);
    }
    ensure(Buffer.byteLength(content) <= 200000, "Changed file is too large.");
    await writeFile(file, content);
    this.checked = "";
  }
  private async restoreGeneratedTypes() {
    const tracked = await execute(this.root, "git", [
      "ls-files",
      "--error-unmatch",
      "next-env.d.ts",
    ]);
    if (tracked.code === 0)
      await this.command("git", ["restore", "next-env.d.ts"]);
  }
  private latestChecks() {
    return ["before", "after", ...this.config.checkScripts].flatMap((name) => {
      const check = this.checks.findLast((item) => item.name === name);
      if (!check) return [];
      const output =
        check.output.length > 4000
          ? check.output.slice(0, 2000) + "\n…\n" + check.output.slice(-2000)
          : check.output;
      return [{ ...check, output }];
    });
  }
  private async digest() {
    ensure(
      (await this.command("git", ["rev-parse", "HEAD"])).output.trim() ===
        this.plan.startSha,
      "The source checkout changed.",
    );
    const paths = (
      await this.command("git", [
        "ls-files",
        "-m",
        "-o",
        "--exclude-standard",
        "-z",
      ])
    ).output
      .split("\0")
      .filter(Boolean);
    if (!paths.includes(regressionPath)) paths.push(regressionPath);
    ensure(paths.length <= 20, "A fix can change at most 20 files.");
    const hash = createHash("sha256");
    for (const path of paths.sort()) {
      await this.path(path, true);
      hash.update(path);
      hash.update(await readFile(join(this.root, path)));
    }
    return hash.digest("hex");
  }
  private async start() {
    if (this.config.buildScript)
      await this.command("npm", ["run", this.config.buildScript]);
    const listener = createServer();
    await new Promise<void>((r) => listener.listen(0, "127.0.0.1", r));
    const port = (listener.address() as { port: number }).port;
    await new Promise<void>((r) => listener.close(() => r()));
    const origin = `http://127.0.0.1:${port}`;
    this.server = spawn("npm", ["run", this.config.startScript], {
      cwd: this.root,
      env: {
        ...environment(),
        PORT: String(port),
        HOST: "127.0.0.1",
        HOSTNAME: "127.0.0.1",
      },
      detached: true,
      stdio: "ignore",
    });
    const server = this.server;
    server.on("error", () => {});
    for (let i = 0; i < 120; i++) {
      executionSignal()?.throwIfAborted();
      if (server.exitCode !== null)
        throw new Error(
          `"npm run ${this.config.startScript}" exited before the app responded.`,
        );
      try {
        const r = await fetch(origin, {
          signal: AbortSignal.any([
            AbortSignal.timeout(1000),
            ...(executionSignal() ? [executionSignal()!] : []),
          ]),
        });
        if (r.ok) return origin;
      } catch {
        // Not ready yet; poll again.
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(
      `The app did not respond. Check that "npm run ${this.config.startScript}" serves it on the PORT environment variable.`,
    );
  }
  async check(phase: "before" | "after") {
    await this.prepare();
    this.checked = "";
    await this.restoreGeneratedTypes();
    const regression = await this.path(regressionPath, true);
    const hash = createHash("sha256")
      .update(await readFile(regression))
      .digest("hex");
    const frozen = await readFile(regression);
    if (phase === "before") {
      ensure(!this.baseline, "The baseline was already recorded.");
      const changed = (
        await this.command("git", ["diff", "--name-only"])
      ).output
        .trim()
        .split("\n")
        .filter(Boolean);
      ensure(
        changed.every((path) => path === regressionPath),
        "The before check must use unchanged source.",
      );
      if (this.plan.startSha !== this.plan.baseSha) {
        await this.command("git", ["restore", regressionPath]);
        await this.command("git", ["checkout", "--detach", this.plan.baseSha]);
        await writeFile(regression, frozen);
      }
    } else
      ensure(
        this.baseline && hash === this.checkHash,
        "A frozen failing baseline is required.",
      );
    const phaseMedia = join(this.media, `${phase}-${++this.captureIndex}`);
    await mkdir(phaseMedia, { recursive: true });
    let origin = "";
    try {
      origin = await this.start();
      const result = await execute(
        this.root,
        process.execPath,
        [
          "--import",
          fileURLToPath(new URL("./repair-recording.mjs", import.meta.url)),
          regressionPath,
        ],
        {
          APP_URL: origin,
          LUX_REPAIR_PHASE: phase,
          LUX_REPAIR_MEDIA: phaseMedia,
        },
      );
      this.checks.push({ name: phase, ...result });
      const videos = (await readdir(phaseMedia)).filter((path) =>
        /^capture-.*\.webm$/.test(path),
      );
      ensure(
        videos.length === 1,
        "Use one browser page per regression capture. " +
          result.output.slice(-2000),
      );
      await this.command("ffmpeg", [
        "-y",
        "-loglevel",
        "error",
        "-i",
        join(phaseMedia, videos[0]!),
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        join(this.media, phase + ".mp4"),
      ]);
      await copyFile(
        join(phaseMedia, phase + ".png"),
        join(this.media, phase + ".png"),
      );
      if (phase === "before") {
        ensure(
          result.code !== 0,
          "The baseline passed; this does not reproduce the bug.",
        );
        ensure(
          /AssertionError|assertion|expect\(/i.test(result.output),
          "The baseline must fail an assertion, not setup.",
        );
        this.baseline = true;
        this.checkHash = hash;
        return { passed: false, ...result };
      }
      ensure(
        result.code === 0,
        "The regression still fails: " + result.output.slice(-2000),
      );
      for (const command of this.config.checkScripts) {
        const checked = await execute(this.root, "npm", ["run", command], {
          APP_URL: origin,
        });
        this.checks.push({ name: command, ...checked });
        ensure(
          checked.code === 0,
          `${command} failed: ${checked.output.slice(-2000)}`,
        );
      }
      await this.restoreGeneratedTypes();
      this.checked = await this.digest();
      return { passed: true, checks: this.latestChecks() };
    } finally {
      if (this.server) stop(this.server);
      this.server = undefined;
      await this.restoreGeneratedTypes();
      if (phase === "before" && this.plan.startSha !== this.plan.baseSha) {
        await rm(regression, { force: true });
        await this.command("git", ["checkout", "--detach", this.plan.startSha]);
        await writeFile(regression, frozen);
      }
    }
  }
  async submission(raw: RepairSubmission): Promise<RepairPayload> {
    const input = repairSubmissionSchema.parse(raw);
    ensure(
      this.checked && this.checked === (await this.digest()),
      "Source changed after checks; run the after checks again.",
    );
    const paths = (
      await this.command("git", [
        "ls-files",
        "-m",
        "-o",
        "--exclude-standard",
        "-z",
      ])
    ).output
      .split("\0")
      .filter(Boolean);
    if (!paths.includes(regressionPath)) paths.push(regressionPath);
    const files = [];
    for (const path of paths) {
      await this.path(path, true);
      const data = await readFile(join(this.root, path));
      ensure(data.length <= 200000, "Changed file is too large.");
      files.push({
        path,
        content: data.toString("base64"),
        mode: "100644" as const,
      });
    }
    ensure(
      this.plan.startSha !== this.plan.baseSha ||
        files.some((f) => f.path !== regressionPath),
      "A source fix is required.",
    );
    const ext = input.kind === "video" ? "mp4" : "png";
    const readMedia = async (phase: "before" | "after") => {
      const path = join(
        /* turbopackIgnore: true */ this.media,
        `${phase}.${ext}`,
      );
      ensure(!(await lstat(path)).isSymbolicLink(), "Media cannot use links.");
      const data = await readFile(/* turbopackIgnore: true */ path);
      ensure(
        data.length > 100 && data.length < 8_000_000,
        "Evidence must be between 100 bytes and 8 MB.",
      );
      ensure(
        input.kind === "image"
          ? data
              .subarray(0, 8)
              .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
          : data.subarray(4, 8).toString() === "ftyp",
        "Invalid evidence format.",
      );
      return {
        path: repairEvidencePath(this.plan.id, phase, input.kind),
        content: data.toString("base64"),
        mode: "100644" as const,
      };
    };
    const media: RepairPayload["media"] = {
      before: await readMedia("before"),
      after: await readMedia("after"),
    };
    const payload = { ...input, files, media, checks: this.latestChecks() };
    ensure(
      Buffer.byteLength(JSON.stringify(payload)) < 3_500_000,
      "Evidence and source exceed the upload limit. Compress the recordings before submitting.",
    );
    return payload;
  }
  async close() {
    if (this.server) stop(this.server);
    const releases = await Promise.allSettled([
      ...(this.media ? [rm(this.media, { recursive: true, force: true })] : []),
      ...(this.owned ? [rm(this.root, { recursive: true, force: true })] : []),
    ]);
    const failures = releases.filter((result) => result.status === "rejected");
    if (failures.length)
      throw new AggregateError(
        failures.map((result) => result.reason),
        "Repair workspace cleanup failed.",
      );
  }
}
