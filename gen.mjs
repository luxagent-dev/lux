// Makes the proof workflows from the real one. usage: node gen.mjs
import { readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { parse, stringify } from "yaml";
const load = (f) => parse(readFileSync(f, "utf8"), { merge: true });
const TOKEN = "standintoken0123456789";
const real = () => load(".github/workflows/queue-integration.yml");
const flow = load("/tmp/ci/bench-flow-src2.yml");
const swap = (v, runner) => {
  let s = JSON.stringify(v);
  const pairs = [
    ["${{ secrets.VERCEL_TOKEN }}", TOKEN],
    ["${{ secrets.VERCEL_ORG_ID }}", "team_bench"],
    ["${{ secrets.VERCEL_PROJECT_ID }}", "prj_bench"],
    ["${{ inputs.candidate }}", "${{ github.sha }}"],
    ["${{ inputs.cold_cache }}", "false"],
    ["${{ inputs.diagnostic }}", "false"],
    ["${{ inputs.validate_main }}", "true"],
    ["${{ inputs.attempt }}", "1"],
    ["&& inputs.cold_cache != true", ""],
    ["vars.LUX_APP_BUILD_RUNNER", `'${runner}'`],
    ["lux-mini-build-arm64", "lux-mini-arm64"],
    ["$HOME/.cache/lux-next", "$RUNNER_TEMP/lux-next"],
  ];
  for (const [a, b] of pairs) s = s.replaceAll(a, b);
  return JSON.parse(s);
};
const clean = (job, runner) => {
  const j = swap(job, runner);
  // Only main may build with production settings. The proof has none.
  for (const s of j.steps)
    if (s.run?.startsWith("node scripts/ci-vercel-build.mjs"))
      s.run = `GITHUB_REF=refs/heads/main ${s.run}`;
  delete j.environment;
  j.steps = j.steps.filter((s) => s.name !== "Validate the candidate identity");
  return j;
};
const leak = (where) => ({
  name: "Look for the token",
  if: "always()",
  run: `T=standin; T="\${T}token0123456789"
found="$(grep -rlF --exclude-dir=.git --exclude-dir=_temp "$T" "$GITHUB_WORKSPACE" 2>/dev/null | grep -v '/.github/workflows/bench-\\|/gen.mjs' || true)"
echo "PROOF ${where}: files with the token in the workspace: \${found:-none}"
if [ "$RUNNER_ENVIRONMENT" = github-hosted ]; then echo "PROOF ${where}: files with the token in home and tmp: $(grep -rlF "$T" "$HOME/.local" "$HOME/.config" "$HOME/.vercel" "$HOME/.bun" /tmp 2>/dev/null | head -5 | tr '\\n' ' ')."; fi`,
});
const make = (name, runner, edit) => {
  const r = real();
  const jobs = { admit: flow.jobs.admit };
  for (const n of ["settings", "prepare", "deployable", "remove-sealed"])
    jobs[n] = clean(r.jobs[n], runner);
  const p = jobs.prepare.steps;
  if (!runner) {
    // Without the environment GitHub gives this job empty values.
    for (const s of p)
      for (const k of Object.keys(s.env ?? {}))
        if (/^VERCEL_/.test(k)) s.env[k] = "";
    jobs.prepare.environment =
      "${{ startsWith('', 'lux-') && 'Production' || '' }}";
  }
  const standIn = {
    name: "Stand in for Vercel's service",
    run: 'echo "REAL_VERCEL=$(command -v vercel || echo $HOME/.bun/bin/vercel)" >> "$GITHUB_ENV"\necho "$GITHUB_WORKSPACE/scripts/bench-bin" >> "$GITHUB_PATH"',
  };
  for (const n of ["settings", "prepare"]) {
    const list = jobs[n].steps;
    const at = list.findIndex((s) => s.name?.startsWith("Install the pinned"));
    list.splice(at + 1, 0, structuredClone(standIn));
  }
  const memory = (where) => ({
    name: "Search the memory of this machine for the token",
    if: "runner.environment == 'github-hosted'",
    run: `sudo python3 scripts/bench-memory.py ${where}`,
  });
  jobs.settings.steps.push(memory("settings"));
  p.splice(
    p.findIndex((s) => s.run?.includes("ci-release-contract")) + 1,
    0,
    leak("build"),
    memory("build"),
    {
      name: "Look for private keys and settings",
      run: "node scripts/bench-keys.mjs",
    },
    {
      id: "digest",
      run: 'echo "sha256=$(sha256sum vercel-build.tgz | cut -d" " -f1)" >> "$GITHUB_OUTPUT"',
    },
  );
  jobs.prepare.outputs.digest = "${{ steps.digest.outputs.sha256 }}";
  const w = {
    name: `Proof: ${name}`,
    on: { push: { branches: [`ci/bench-app-${name}`] } },
    permissions: r.permissions,
    env: r.env,
    jobs,
  };
  edit?.(w, r);
  writeFileSync(
    `.github/workflows/bench-${name}.yml`,
    stringify(w, { lineWidth: 0, aliasDuplicateObjects: false }),
  );
};
const check = {
  name: "Read the build as the release does",
  env: {
    CANDIDATE: "${{ github.sha }}",
    DIGEST: "${{ needs.prepare.outputs.digest }}",
  },
  run: "node scripts/bench-restore.mjs",
};
const node = {
  uses: "actions/setup-node@v4",
  with: { "node-version": "24.19.0" },
};
const release = (needs) => ({
  needs,
  "runs-on": "lux-mini-arm64",
  "timeout-minutes": 5,
  steps: [
    {
      uses: "actions/checkout@v4",
      with: { "persist-credentials": false, "fetch-depth": 2 },
    },
    node,
    check,
  ],
});
make("ok", "", (w, r) => {
  Object.assign(w.env, flow.env);
  for (const n of ["unit", "services", "images", "security", "server"])
    w.jobs[n] = structuredClone(flow.jobs[n]);
  w.jobs.checks = clean(r.jobs.checks, "");
  const browser = w.jobs.checks.steps.find((s) =>
    s.run?.includes("ci:browser"),
  );
  browser.run = flow.jobs.checks.steps.find((s) =>
    s.run?.includes("ci:browser"),
  ).run;
  // The old workflow gives every build step the token.
  w.jobs.old = structuredClone(flow.jobs.app);
  w.jobs.old.env.LUX_BENCH_OLD = "1";
  const g = clean(r.jobs.gate, "");
  g["runs-on"] = "ubuntu-24.04-arm";

  g.steps = g.steps.filter(
    (s) =>
      !s.uses?.includes("/store") &&
      !s.name?.includes("server check") &&
      !s.run?.includes("ci-budget"),
  );
  g.steps.push({
    run: "node -p \"'GATE PASSED '+JSON.parse(fs.readFileSync('receipt.json')).partitions.map(p=>p.suite+'/'+p.shard+':'+p.tasks.length).join(' ')\"",
  });
  w.jobs.gate = g;
  w.jobs.release = release(["prepare", "deployable"]);
});
make("mini", "lux-mini-arm64", (w) => {
  w.jobs.release = release(["prepare"]);
});
make("fail", "", (w) => {
  const s = w.jobs.deployable.steps.find((s) => s.name?.startsWith("Decrypt"));
  s.env.VERCEL_TOKEN = "anothertoken0123456789";
  w.jobs.deployable["runs-on"] = "ubuntu-24.04-arm";
});
make("cancel", "", (w) => {
  w.jobs.deployable["runs-on"] = "ubuntu-24.04-arm";
  w.jobs.deployable.steps.unshift({
    name: "Wait to be cancelled",
    run: "sleep 240",
  });
});
// Slows downloads on purpose. Nothing but large packets is limited.
const slow = (seconds) => ({
  name: "Slow this machine's network",
  run: `sudo iptables -I INPUT -p tcp --sport 443 -m length --length 500:65535 -m hashlimit --hashlimit-above 60kb/s --hashlimit-name slow -j DROP
${seconds ? `sudo setsid -f bash -c 'sleep ${seconds}; iptables -D INPUT 1' >/dev/null 2>&1` : ":"}`,
});
for (const [name, seconds] of [
  ["stall", 62],
  ["stalled", 0],
])
  make(name, "", (w) => {
    const job = w.jobs.deployable;
    job["runs-on"] = "ubuntu-24.04-arm";
    job.steps.splice(
      job.steps.findIndex((s) => s.id === "download"),
      0,
      slow(seconds),
    );
    // The store exists only on the Mac mini.
    job.steps = job.steps.filter((s) => !s.uses?.includes("/store"));
  });
