import { parse } from "yaml";

// Rules shared by the sandbox's test runner and by Lux, which checks the
// runner's answer again before it saves or publishes anything. This file must
// not import anything that needs Lux's server: the runner is one bundled file.

export const TEST_RUNNERS = [
  "vitest",
  "jest",
  "mocha",
  "ava",
  "node",
  "tsx",
] as const;
export type TestRunner = (typeof TEST_RUNNERS)[number];
export const NPM_REGISTRY = "https://registry.npmjs.org/";
/** A test must fail this many times in a row to count as reproducing a bug. */
export const REPRODUCTION_RUNS = 3;
export const TEST_OUTPUT_LIMIT = 8000;
const FILE = /^[A-Za-z0-9_@.[\]()+-]+$/;

export const safeRepositoryPath = (path: string) =>
  path.length > 0 &&
  path.length < 240 &&
  path
    .split("/")
    .every((part) => FILE.test(part) && !part.startsWith(".") && part !== "");

/** The command that runs one test file, relative to its package's folder. */
export function testCommand(runner: TestRunner, file: string) {
  return {
    vitest: ["vitest", "run", file],
    jest: ["jest", "--ci", "--runTestsByPath", file],
    mocha: ["mocha", file],
    ava: ["ava", file],
    node: ["node", "--test", file],
    tsx: ["tsx", "--test", file],
  }[runner];
}

/** Why a path can't hold the new test, or nothing. */
export function testPathProblem(path: string) {
  if (!safeRepositoryPath(path) || path.split("/").includes("node_modules"))
    return "Use a path inside the repository, without hidden folders.";
  if (!/\.(c|m)?[jt]sx?$/.test(path))
    return "Write the test in JavaScript or TypeScript.";
  if (!/(^|[/._-])(test|tests|spec|__tests__)([/._-]|$)/i.test(path))
    return "Give the file a name or folder that marks it as a test.";
}

/**
 * Whether a file decides how tests run instead of what the software does. A
 * fix that changes one could make the test pass without fixing the bug.
 */
export function controlsTests(path: string) {
  const parts = path.split("/");
  const name = parts.at(-1)!.toLowerCase();
  return (
    parts.some((part) => part.startsWith(".")) ||
    parts.some((part) =>
      /^(node_modules|patches|__mocks__|mocks?|__fixtures__|fixtures?|__tests__|tests?|specs?|e2e|testing|test-utils?|__snapshots__)$/i.test(
        part,
      ),
    ) ||
    /^(package|package-lock|npm-shrinkwrap|composer|deno|bunfig)\.(json|jsonc|toml)$/.test(
      name,
    ) ||
    /(^|[-.])lock([-.]|$)|^pnpm-/.test(name) ||
    /\.config\.|rc\.(c|m)?(js|ts|json|ya?ml)$|^tsconfig.*\.json$/.test(name) ||
    /^(jest|vitest|mocha|ava|babel|karma|playwright)[.-]/.test(name) ||
    /(^|[.-])(setup|teardown)([.-]|$)|setup-?tests?|(global|test)-?setup/.test(
      name,
    ) ||
    /[.-](test|spec|mock|snap|stub|fixture)s?\./.test(name) ||
    name.endsWith(".snap")
  );
}

/** Why a fix may not change this file, or nothing. */
export function fixPathProblem(path: string, sourcePaths: string[]) {
  if (!safeRepositoryPath(path)) return `\`${path}\` is not a source file.`;
  if (controlsTests(path))
    return `\`${path}\` decides how tests run, so a fix can't change it.`;
  if (!sourcePaths.some((folder) => path.startsWith(folder + "/")))
    return `\`${path}\` is outside the source folders ${sourcePaths.join(", ")}.`;
}

/**
 * The message the deciding assertion must carry. Lux makes it from the finding,
 * so a crash, a timeout or another failed test can't look like the reported bug.
 */
export function failureMarker(title: string) {
  const text = title
    .replace(/[^A-Za-z0-9 ,.-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100)
    .trim();
  return `Lux finding: ${text}`;
}

/** Whether the output shows that the marked assertion is what failed. */
export function failedForReason(output: string, marker: string) {
  const text = output.replace(/\s+/g, " ");
  let at = text.indexOf(marker);
  for (; at >= 0; at = text.indexOf(marker, at + 1))
    if (
      // node, mocha, vitest, then jest, then ava.
      /(AssertionError|ERR_ASSERTION)(?: \[ERR_ASSERTION\])?\]?\s*:?\s*$|Message:\s*$|AssertionError[^]{0,400}message: ['"`]$/.test(
        text.slice(Math.max(0, at - 500), at),
      )
    )
      return true;
  return false;
}

const FROM_ELSEWHERE =
  "The lockfile has a package from outside the npm registry, such as a Git repository. Lux only installs packages from the npm registry.";
/** Why Lux won't install from this lockfile, or nothing. */
export function lockfileProblem(name: string, text: string) {
  try {
    if (name === "pnpm-lock.yaml") {
      const lock = parse(text) as {
        packages?: Record<string, { resolution?: Record<string, unknown> }>;
      };
      for (const [key, value] of Object.entries(lock.packages ?? {})) {
        const resolution = Object.keys(value?.resolution ?? {});
        if (
          /:|^(?!@)[^@]*\//.test(key.replace(/^\//, "").replace(/\(.*$/, "")) ||
          resolution.some((field) => field !== "integrity")
        )
          return FROM_ELSEWHERE;
      }
      return;
    }
    type Entry = {
      resolved?: unknown;
      version?: unknown;
      link?: boolean;
      dependencies?: Record<string, Entry>;
    };
    const lock = JSON.parse(text) as {
      packages?: Record<string, Entry>;
      dependencies?: Record<string, Entry>;
    };
    const elsewhere = (entry: Entry): boolean =>
      (!entry.link &&
        ((entry.resolved !== undefined &&
          entry.resolved !== false &&
          !String(entry.resolved).startsWith(NPM_REGISTRY)) ||
          /[:/]/.test(String(entry.version ?? "")))) ||
      // Version 2 lists requirements here as text, and they decide nothing.
      Object.values(entry.dependencies ?? {}).some(
        (item) => typeof item === "object" && elsewhere(item),
      );
    if (
      Object.values(lock.packages ?? {}).some(elsewhere) ||
      (!lock.packages && Object.values(lock.dependencies ?? {}).some(elsewhere))
    )
      return FROM_ELSEWHERE;
  } catch {
    return "Lux couldn't read the lockfile.";
  }
}

// Settings that only change which versions fit together. Everything else in
// pnpm's own file, such as hooks, registries and build permissions, is dropped.
const PNPM_SETTINGS = [
  "packages",
  "catalog",
  "catalogs",
  "overrides",
  "packageExtensions",
  "patchedDependencies",
  "ignoredOptionalDependencies",
  "autoInstallPeers",
  "excludeLinksFromLockfile",
  "dedupePeerDependents",
  "strictPeerDependencies",
  "linkWorkspacePackages",
  "nodeLinker",
  "shamefullyHoist",
  "hoistPattern",
  "publicHoistPattern",
];
/** pnpm's workspace file with only the settings above. JSON is valid YAML. */
export function safePnpmWorkspace(text: string) {
  const value = (parse(text) ?? {}) as Record<string, unknown>;
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(value).filter(([key]) => PNPM_SETTINGS.includes(key)),
    ),
  );
}

const NPMRC_SETTINGS = {
  npm: /^\s*(legacy-peer-deps|strict-peer-deps)\s*=\s*(true|false)\s*$/,
  pnpm: /^\s*(?:(strict-peer-dependencies|shamefully-hoist)\s*=\s*(true|false)|(node-linker)\s*=\s*(hoisted|isolated))\s*$/,
};
/** Command-line flags for the few harmless settings of a removed `.npmrc`. */
export function safeNpmrcFlags(text: string, manager: "npm" | "pnpm") {
  return text.split("\n").flatMap((line) => {
    const match = NPMRC_SETTINGS[manager].exec(line);
    return match ? [`--${match[1] ?? match[3]}=${match[2] ?? match[4]}`] : [];
  });
}

const SECRETS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:gh[oprsu]_|github_pat_|glpat-|npm_|xox[abeoprs]-|sk-|sk_live_|sk_test_|rk_live_|whsec_|lux_)[A-Za-z0-9_-]{8,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bAIza[A-Za-z0-9_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?/g,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
];
/* oxlint-disable no-control-regex -- Repository code can print any byte. */
const COLORS =
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|.)/g;
// Control characters, and invisible ones that reorder or hide text.
const HIDDEN =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;
/* oxlint-enable no-control-regex */
/**
 * Text that repository code printed, made safe to show: no colors or control
 * characters, nothing that looks like a secret, and only its start and end.
 */
export function safeOutput(raw: string, limit = TEST_OUTPUT_LIMIT) {
  let text = raw
    .replace(COLORS, "")
    .replace(/\r\n?/g, "\n")
    .replace(HIDDEN, "");
  for (const pattern of SECRETS) text = text.replace(pattern, "[redacted]");
  text = text
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1[redacted]@")
    .replace(
      /((?:password|passwd|secret|token|api[-_]?key|access[-_]?key|credential)[A-Z0-9_-]*["']?\s*[:=]\s*["']?)[^\s"',;]{4,}/gi,
      "$1[redacted]",
    );
  if (text.length <= limit) return text;
  const half = Math.floor((limit - 5) / 2);
  return `${text.slice(0, half)}\n…\n${text.slice(-half)}`;
}
