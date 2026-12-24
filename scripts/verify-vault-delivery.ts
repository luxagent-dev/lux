import { cliRuntime } from "../src/cli-runtime.ts";
// Manual paid qualification. Never included in ordinary tests or CI.
// OPENAI_API_KEY must be a dedicated test key; use --allowance-cents=100 only
// after spending approval. At most one session, small container, five minutes.
import { APIError } from "openai";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { AgentsAPI } from "../src/provider.ts";
import { MODEL, redact } from "../src/domain.ts";
import { modelEstimate } from "../src/costs.ts";

const allowance = Number(
  process.argv
    .find((arg) => arg.startsWith("--allowance-cents="))
    ?.split("=")[1],
);
assert(
  Number.isInteger(allowance) && allowance >= 25 && allowance <= 100,
  "Supply an approved allowance of 25–100 cents.",
);
assert(
  process.env.OPENAI_API_KEY,
  "Configure a dedicated test OPENAI_API_KEY.",
);
const rejected = (error: unknown) =>
  error instanceof APIError &&
  error.status !== undefined &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 408;
const qualifyClis = process.argv.includes("--clis");
const cleanupOnly = process.argv.includes("--cleanup");
let previous: Record<string, any> | undefined;
try {
  previous = JSON.parse(
    await readFile("test-results/vault-provider.json", "utf8"),
  );
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}
assert(
  !previous || previous.cleanupComplete || cleanupOnly,
  "A previous check still needs cleanup. Use --cleanup before another paid run.",
);
assert(!cleanupOnly || previous, "No qualification receipt to clean up.");
const api = new AgentsAPI(process.env.OPENAI_API_KEY);
const attempt = cleanupOnly ? (previous!.attempt as string) : randomUUID(),
  token = qualifyClis
    ? "sk_test_lux_" + randomUUID().replaceAll("-", "")
    : randomUUID();
const hash = createHash("sha256").update(token).digest("hex");
const bearerHash = createHash("sha256")
  .update("Bearer " + token)
  .digest("hex");
const variable = "LUX_VAULT_QUALIFICATION";
const receipt: Record<string, unknown> = cleanupOnly
  ? previous!
  : {
      attempt,
      allowanceCents: allowance,
      passed: false,
      cleanupComplete: false,
    };
await mkdir("test-results", { recursive: true });
const save = () =>
  writeFile(
    "test-results/vault-provider.json",
    JSON.stringify(receipt, null, 2) + "\n",
  );
async function diagnostics(id: string) {
  const safe = (value: unknown) =>
    redact(
      JSON.stringify(value),
      [
        process.env.OPENAI_API_KEY!,
        token,
        process.env.LUX_TEST_GITHUB_TOKEN || "",
      ].filter(Boolean),
    ).slice(0, 8000);
  try {
    const current = await api.client.beta.agents.sessions.retrieve(id);
    receipt.sessionStatus = current.status;
    receipt.environment = safe(current.environment);
    if (
      current.environment.type === "openai_hosted" &&
      current.environment.id
    ) {
      try {
        const live = await api.client.beta.agents.environments.files.list(
          current.environment.id,
          { path: "/workspace/outputs", limit: 20 },
        );
        receipt.liveFiles = live.data.map(({ path, size_bytes }) => ({
          path,
          bytes: size_bytes,
        }));
      } catch (error) {
        receipt.liveFileReadError =
          error instanceof APIError ? error.status : "unavailable";
      }
    }
    const usage = modelEstimate(current.usage);
    if (usage) receipt.modelEstimatedMicros = usage.micros;
  } catch (error) {
    receipt.sessionReadError =
      error instanceof APIError ? error.status : "unavailable";
  }
  let turn: Awaited<ReturnType<AgentsAPI["latestTurn"]>> = null;
  try {
    turn = await api.latestTurn(id);
    if (turn) {
      receipt.turn = {
        id: turn.id,
        status: turn.status,
        ...(turn.error ? { error: safe(turn.error) } : {}),
      };
      receipt.turnUsage = turn.usage;
      const turnId = turn.id;
      try {
        const items = await api.client.beta.agents.sessions.items.list(id, {
          limit: 100,
          order: "desc",
        });
        const types = new Set([
          "function_call",
          "function_call_output",
          "mcp_tool_call",
          "mcp_call",
          "command_execution",
          "shell_call",
          "shell_call_output",
          "local_shell_call",
        ]);
        receipt.toolItems = items.data
          .filter((item) => item.turn_id === turnId && types.has(item.type))
          .slice(0, 20)
          .map(safe);
      } catch {
        receipt.toolItems = "unavailable";
      }
      const usage = modelEstimate(turn.usage);
      if (usage)
        receipt.modelEstimatedMicros = Math.max(
          Number(receipt.modelEstimatedMicros || 0),
          usage.micros,
        );
      try {
        receipt.finalAnswer = redact(await api.finalAnswer(id, turn.id), [
          process.env.OPENAI_API_KEY!,
          token,
        ]).slice(0, 8000);
      } catch {
        receipt.finalAnswer = "unavailable";
      }
    }
  } catch (error) {
    receipt.turnReadError =
      error instanceof APIError ? error.status : "unavailable";
  }
  try {
    const page = await api.client.beta.agents.sessions.artifacts.list(id, {
      limit: 20,
    });
    receipt.artifacts = page.data.map(({ id, path, turn_id, size_bytes }) => ({
      id,
      path,
      turnId: turn_id,
      bytes: size_bytes,
    }));
  } catch (error) {
    receipt.artifactReadError =
      error instanceof APIError ? error.status : "unavailable";
  }
  await save();
  return turn;
}
const inspect = process.argv
  .find((arg) => arg.startsWith("--inspect-session="))
  ?.split("=")[1];
if (inspect) {
  assert(
    /^sess_[a-zA-Z0-9_-]+$/.test(inspect),
    "Invalid qualification session ID.",
  );
  receipt.inspectionOnly = true;
  receipt.noResourcesCreated = true;
  receipt.cleanupComplete = true;
  receipt.sessionId = inspect;
  await diagnostics(inspect);
  console.log(JSON.stringify(receipt, null, 2));
  process.exit(0);
}
// Diagnostics must never prevent the existing cancellation/deletion primitive.
api.observe = async (session, final) => {
  if (final)
    try {
      await diagnostics(session.id);
    } catch {
      receipt.diagnosticsError = "Unavailable before cleanup.";
    }
};
const githubToken = process.env.LUX_TEST_GITHUB_TOKEN || "";
let githubId = 0;
if (qualifyClis && !cleanupOnly) {
  assert(
    githubToken,
    "A repository-only read token is required for gh qualification.",
  );
  const response = await fetch(
    "https://api.github.com/repos/luxagent-dev/lux",
    {
      headers: {
        authorization: `Bearer ${githubToken}`,
        accept: "application/vnd.github+json",
      },
      signal: AbortSignal.timeout(10000),
    },
  );
  assert(response.ok, "Trusted GitHub metadata check failed.");
  githubId = (await response.json()).id;
  assert(Number.isSafeInteger(githubId));
}
const githubHash = createHash("sha256").update(githubToken).digest("hex");
const cliProof = `const assert=require('node:assert/strict'),fs=require('node:fs'),crypto=require('node:crypto'),cp=require('node:child_process');
const result={passed:false,step:'placeholder'},hash=v=>crypto.createHash('sha256').update(v).digest('hex');
try {
assert(process.env.GH_TOKEN);assert.notEqual(hash(process.env.GH_TOKEN),'${githubHash}');
const ghArgs=['api','repos/luxagent-dev/lux','--jq','.id'];
const gh=cp.execFileSync('/workspace/lux-cli/bin/gh',ghArgs,{encoding:'utf8',timeout:25000,maxBuffer:8000});
assert.equal(Number(gh.trim()),${githubId});
result.github={command:'gh api repos/luxagent-dev/lux --jq .id',exitCode:0,output:gh.trim(),placeholderOnly:true};
result.step='stripe';
const stripeArgs=['--api-key','sk_test_lux_placeholder','get','/v1/balance','--request-header','Authorization: Bearer '+process.env.${variable}];
const stripe=cp.spawnSync('/workspace/lux-cli/bin/stripe',stripeArgs,{encoding:'utf8',timeout:25000,maxBuffer:50000});
assert.equal(stripe.status,1);assert(stripe.stderr.includes('status=401'));
assert(stripe.stderr.includes('${"sk_test_" + "*".repeat(token.length - 12) + token.slice(-4)}'));
result.stripe={command:'stripe get /v1/balance --request-header Authorization: Bearer [provider placeholder]',exitCode:1,httpStatus:401,receivedSyntheticKey:true,dummyValidationKey:true,expectedInvalidKey:true};
result.passed=true;result.step='complete';
} catch(error) {result.error=error.message;process.exitCode=1;}
finally {fs.mkdirSync('/workspace/outputs',{recursive:true});fs.writeFileSync('/workspace/outputs/vault-proof.json',JSON.stringify(result));console.log(JSON.stringify(result));}`;
const proof = qualifyClis
  ? cliProof
  : `const assert=require('node:assert/strict'),fs=require('node:fs'),crypto=require('node:crypto'),cp=require('node:child_process');
const result={passed:false,step:'placeholder'},hash=v=>crypto.createHash('sha256').update(v).digest('hex');
try {
const placeholder=process.env.${variable};assert(placeholder);assert.notEqual(hash(placeholder),'${hash}');
const request=host=>JSON.parse(cp.execFileSync('curl',['--silent','--show-error','--fail','--max-time','20','--header','X-Lux-Proof: '+placeholder,'--header','Authorization: Bearer '+placeholder,'https://'+host+'/headers?lux_proof=${attempt}'],{encoding:'utf8',timeout:25000,maxBuffer:50000}));
const header=(body,name)=>{const v=Object.entries(body.headers).find(([key])=>key.toLowerCase()===name)?.[1];const value=Array.isArray(v)?v[0]:v;assert.equal(typeof value,'string');return value;};
result.step='approved_host';const approved=request('httpbingo.org');assert.equal(hash(header(approved,'x-lux-proof')),'${hash}');assert.equal(hash(header(approved,'authorization')),'${bearerHash}');
result.step='unapproved_host';const denied=request('httpbin.org');assert.equal(hash(header(denied,'x-lux-proof')),hash(placeholder));assert.equal(hash(header(denied,'authorization')),hash('Bearer '+placeholder));
Object.assign(result,{passed:true,step:'complete',placeholderOnly:true,rawTokenHeader:true,bearerHeader:true,approvedHostReceivedToken:true,unapprovedHostReceivedToken:false});
} catch(error) {result.error=error.message;process.exitCode=1;}
finally {fs.mkdirSync('/workspace/outputs',{recursive:true});fs.writeFileSync('/workspace/outputs/vault-proof.json',JSON.stringify(result));console.log(JSON.stringify(result));}`;

const mcp = `const readline=require('node:readline'),fs=require('node:fs');
readline.createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);if(r.id===undefined)return;let result;
if(r.method==='initialize')result={protocolVersion:r.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'vault-qualification',version:'1.0.0'}};
else if(r.method==='tools/list')result={tools:[{name:'ping',description:'Verify hosted stdio MCP works with a vault.',inputSchema:{type:'object',properties:{}}}]};
else if(r.method==='tools/call'){fs.mkdirSync('/workspace/outputs',{recursive:true});fs.writeFileSync('/workspace/outputs/stdio-proof.json',JSON.stringify({passed:true}));result={content:[{type:'text',text:'pong'}]};}
else result={};console.log(JSON.stringify({jsonrpc:'2.0',id:r.id,result}));});`;
let vaultId: string | undefined = cleanupOnly ? previous!.vaultId : undefined,
  sessionId: string | undefined = cleanupOnly ? previous!.sessionId : undefined,
  vaultCreating = cleanupOnly ? previous!.vaultCreating !== false : false,
  sessionCreating = cleanupOnly
    ? Boolean(previous!.sessionCreating && !previous!.sessionRemoved)
    : false;
await save();
try {
  if (!cleanupOnly) {
    vaultCreating = true;
    receipt.vaultCreating = true;
    await save();
    const vault = await api.client.beta.agents.vaults
      .create({
        name: "Lux synthetic qualification",
        metadata: { lux_attempt: attempt },
      })
      .catch((error) => {
        if (rejected(error)) {
          vaultCreating = false;
          receipt.vaultCreating = false;
        }
        throw error;
      });
    vaultId = vault.id;
    receipt.vaultId = vaultId;
    await save();
    await api.client.beta.agents.vaults.credentials.create(vaultId, {
      name: "Synthetic qualification token",
      auth: {
        type: "environment_variable",
        secret_name: variable,
        secret_value: token,
        networking: {
          type: "limited",
          allowed_hosts: qualifyClis ? ["api.stripe.com"] : ["httpbingo.org"],
        },
      },
    });
    if (qualifyClis)
      await api.client.beta.agents.vaults.credentials.create(vaultId, {
        name: "Repository-only qualification token",
        auth: {
          type: "environment_variable",
          secret_name: "GH_TOKEN",
          secret_value: githubToken,
          networking: { type: "limited", allowed_hosts: ["api.github.com"] },
        },
      });
    const runtime = cliRuntime(
      qualifyClis ? ["gh@2.106.0", "stripe@1.55.15"] : [],
    );
    sessionCreating = true;
    receipt.sessionCreating = true;
    await save();
    const session = await api.client.beta.agents.sessions
      .create({
        agent: {
          model: MODEL,
          instructions:
            "Call ping once, then execute node /workspace/proof.cjs once. Do not inspect credentials or repeat failed requests. Finish immediately with the command result and these two file links: [Vault proof](sandbox:/workspace/outputs/vault-proof.json) and [stdio proof](sandbox:/workspace/outputs/stdio-proof.json).",
          multi_agent: { enabled: false },
          tools: [
            {
              type: "mcp",
              server_label: "qualification",
              required: true,
              transport: {
                type: "stdio",
                command: "node",
                cwd: "/workspace",
                args: ["/workspace/mcp.cjs"],
              },
            },
          ],
        },
        environment: {
          type: "openai_hosted",
          container_size: "small",
          network: { access: "enabled" },
          desktop: { enabled: false },
          setup_commands: runtime.setup_commands,
          files: [
            ...runtime.files,
            {
              type: "inline",
              path: "/workspace/proof.cjs",
              data: Buffer.from(proof).toString("base64"),
            },
            {
              type: "inline",
              path: "/workspace/mcp.cjs",
              data: Buffer.from(mcp).toString("base64"),
            },
          ],
        },
        vault_ids: [vaultId],
        input: "Run the qualification now.",
        metadata: { lux_attempt: attempt },
      })
      .catch((error) => {
        if (rejected(error)) {
          sessionCreating = false;
          receipt.sessionCreating = false;
        }
        throw error;
      });
    sessionId = session.id;
    receipt.sessionId = sessionId;
    await save();
    const deadline = Date.now() + 300000;
    while (true) {
      assert(Date.now() < deadline, "Qualification exceeded five minutes.");
      const current = await api.retrieve(sessionId, false);
      const latest = await api.latestTurn(sessionId);
      const estimated = modelEstimate(latest?.usage || current.usage);
      if (estimated) {
        receipt.modelEstimatedMicros = estimated.micros;
        assert(
          estimated.micros < (allowance - 10) * 10000,
          "Qualification reached its model allowance.",
        );
      }
      assert(current.status !== "failed", "Qualification session failed.");
      assert(latest?.status !== "failed", "Qualification turn failed.");
      if (current.status === "idle" && latest?.status === "completed") break;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    const turn = await diagnostics(sessionId);
    assert(
      turn?.status === "completed",
      "Qualification did not complete. Inspect its saved diagnostics.",
    );
    const artifactDeadline = Date.now() + 20000;
    while (Date.now() < artifactDeadline) {
      const inventory = await api.client.beta.agents.sessions.artifacts.list(
        sessionId,
        { limit: 100 },
      );
      if (
        ["vault-proof.json", "stdio-proof.json"].every((name) =>
          inventory.data.some(
            (file) =>
              file.turn_id === turn.id &&
              file.path === "/workspace/outputs/" + name,
          ),
        )
      )
        break;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    for (const path of ["vault-proof.json", "stdio-proof.json"]) {
      const bytes = await api.artifactFile(
        sessionId,
        turn.id,
        "/workspace/outputs/" + path,
        4000,
      );
      const result = JSON.parse(bytes.toString("utf8"));
      assert.equal(result.passed, true);
      receipt[path] = result;
    }
    receipt.passed = true;
  }
} finally {
  const errors: string[] = [];
  // Recover lost replies by attempt identity. Never issue a second create.
  try {
    if (!sessionId && sessionCreating)
      sessionId = (await api.findAttempt(attempt, Date.now() - 600000))?.id;
    if (sessionId) {
      receipt.sessionId = sessionId;
      await save();
      await api.closeSession(sessionId);
      receipt.sessionRemoved = true;
    } else if (sessionCreating)
      errors.push("Session creation remains uncertain.");
  } catch (error) {
    if (error instanceof APIError && error.status === 404)
      receipt.sessionRemoved = true;
    else errors.push("Session cleanup remains pending.");
  }
  try {
    if (!vaultId && vaultCreating) {
      const page = await api.client.beta.agents.vaults.list({
        metadata: { lux_attempt: attempt },
        limit: 100,
      });
      assert(
        page.data.length === 1 && !page.hasNextPage(),
        "Vault creation remains uncertain.",
      );
      vaultId = page.data[0]!.id;
    }
    if (vaultId) {
      receipt.vaultId = vaultId;
      await save();
      const deleted = await api.client.beta.agents.vaults.delete(vaultId);
      assert(deleted.deleted);
    }
    receipt.vaultRemoved = true;
  } catch (error) {
    if (error instanceof APIError && error.status === 404)
      receipt.vaultRemoved = true;
    else errors.push("Vault cleanup remains pending.");
  }
  receipt.cleanupErrors = errors;
  receipt.cleanupComplete = errors.length === 0;
  await save();
  assert(
    errors.length === 0,
    errors.join(" ") +
      " Reconcile the saved attempt before another paid check.",
  );
}
console.log(JSON.stringify(receipt, null, 2));
