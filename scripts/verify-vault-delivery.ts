// Manual paid qualification. Never included in ordinary tests or CI.
// OPENAI_API_KEY must be a dedicated test key; use --allowance-cents=100 only
// after spending approval. At most one session, small container, five minutes.
import { APIError } from "openai";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { AgentsAPI } from "../src/provider.ts";
import { MODEL } from "../src/domain.ts";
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
  token = randomUUID();
const hash = createHash("sha256").update(token).digest("hex");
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
const proof = `const assert=require('node:assert/strict'),fs=require('node:fs'),crypto=require('node:crypto');
const hash=v=>crypto.createHash('sha256').update(v).digest('hex');
(async()=>{const placeholder=process.env.${variable};assert(placeholder);assert.notEqual(hash(placeholder),'${hash}');
const allowed=await fetch('https://httpbingo.org/headers',{headers:{'X-Lux-Proof':placeholder},signal:AbortSignal.timeout(20000)});assert(allowed.ok);
const body=await allowed.json();const actual=body.headers['X-Lux-Proof']??body.headers['x-lux-proof'];assert.equal(hash(Array.isArray(actual)?actual[0]:actual),'${hash}');
const forbidden=await fetch('https://httpbin.org/headers',{headers:{'X-Lux-Proof':placeholder},signal:AbortSignal.timeout(20000)});
if(forbidden.ok){const body=await forbidden.json();const actual=body.headers['X-Lux-Proof']??body.headers['x-lux-proof'];assert.notEqual(hash(Array.isArray(actual)?actual[0]:actual??''),'${hash}');}
fs.mkdirSync('/workspace/outputs',{recursive:true});fs.writeFileSync('/workspace/outputs/vault-proof.json',JSON.stringify({passed:true,placeholderOnly:true,approvedHostReceivedToken:true,unapprovedHostReceivedToken:false,unapprovedStatus:forbidden.status}));console.log('Vault checks passed.');})().catch(e=>{console.error(e.message);process.exitCode=1;});`;
const mcp = `const readline=require('node:readline'),fs=require('node:fs');
readline.createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);if(r.id===undefined)return;let result;
if(r.method==='initialize')result={protocolVersion:r.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'vault-qualification',version:'1.0.0'}};
else if(r.method==='tools/list')result={tools:[{name:'ping',description:'Verify hosted stdio MCP works with a vault.',inputSchema:{type:'object',properties:{}}}]};
else if(r.method==='tools/call'){fs.mkdirSync('/workspace/outputs',{recursive:true});fs.writeFileSync('/workspace/outputs/stdio-proof.json',JSON.stringify({passed:true}));result={content:[{type:'text',text:'pong'}]};}
else result={};console.log(JSON.stringify({jsonrpc:'2.0',id:r.id,result}));});`;
let vaultId: string | undefined = cleanupOnly ? previous!.vaultId : undefined,
  sessionId: string | undefined = cleanupOnly ? previous!.sessionId : undefined,
  sessionCreating = cleanupOnly
    ? Boolean(previous!.sessionCreating && !previous!.sessionRemoved)
    : false;
await save();
try {
  if (!cleanupOnly) {
    const vault = await api.client.beta.agents.vaults.create({
      name: "Lux synthetic qualification",
      metadata: { lux_attempt: attempt },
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
        networking: { type: "limited", allowed_hosts: ["httpbingo.org"] },
      },
    });
    sessionCreating = true;
    receipt.sessionCreating = true;
    await save();
    const session = await api.client.beta.agents.sessions.create({
      agent: {
        model: MODEL,
        instructions:
          "Call ping once, then execute node /workspace/proof.cjs once. Do not inspect credentials or repeat failed requests. Finish immediately with the command result.",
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
        files: [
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
    });
    sessionId = session.id;
    receipt.sessionId = sessionId;
    await save();
    const deadline = Date.now() + 300000;
    while (true) {
      assert(Date.now() < deadline, "Qualification exceeded five minutes.");
      const current = await api.retrieve(sessionId, false);
      const estimated = modelEstimate(current.usage);
      if (estimated) {
        receipt.modelEstimatedMicros = estimated.micros;
        assert(
          estimated.micros < (allowance - 10) * 10000,
          "Qualification reached its model allowance.",
        );
      }
      assert(current.status !== "failed", "Qualification session failed.");
      if (current.status === "idle") break;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    const turn = await api.latestTurn(sessionId);
    assert(turn, "No completed qualification turn.");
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
    if (!vaultId) {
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
    receipt.vaultId = vaultId;
    await save();
    const deleted = await api.client.beta.agents.vaults.delete(vaultId);
    assert(deleted.deleted);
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
