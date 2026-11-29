import { readFileSync } from "node:fs";
import type { AgentsAPI } from "./provider.ts";
// This is configuration for the provider's standard agent, never a second agent
// loop. The same browser executor, evidence storage, and policy run on all hosts.
export function managedSandbox(
  request: ReturnType<AgentsAPI["vanillaRequest"]>,
) {
  const env = request.environment;
  const files = [
    ...(env.files || []),
    {
      type: "inline" as const,
      path: "/workspace/lux-browser/bridge.cjs",
      data: readFileSync("dist/sandbox-browser-bridge.cjs").toString("base64"),
    },
  ];
  const bootstrap = `const fs=require('node:fs'),cp=require('node:child_process');\nconst config=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));\nfs.mkdirSync('/workspace',{recursive:true});\nfs.mkdirSync('/mnt/session/outputs',{recursive:true});\nif(!fs.existsSync('/workspace/outputs'))fs.symlinkSync('/mnt/session/outputs','/workspace/outputs');\nfor(const f of config.files){fs.mkdirSync(require('node:path').dirname(f.path),{recursive:true});fs.writeFileSync(f.path,Buffer.from(f.data,'base64'),{mode:0o600});}\nObject.assign(process.env,config.env);\nfs.writeFileSync('/workspace/lux-env.sh',Object.entries(config.env).map(([k,v])=>'export '+k+'='+"'"+String(v).replaceAll("'","'\\\\''")+"'").join('\\n'),{mode:0o600});\nfor(const setup of config.commands)cp.execFileSync('/bin/sh',['-c',setup.command],{cwd:setup.cwd||'/workspace',env:process.env,stdio:'inherit',timeout:180000});\nconst log=fs.openSync('/workspace/outputs/browser/bridge.log','a');\nconst child=cp.spawn(process.execPath,['/workspace/lux-browser/bridge.cjs','serve'],{detached:true,stdio:['ignore',log,log],env:process.env});child.unref();\nfor(let i=0;i<200&&!fs.existsSync('/workspace/lux-browser/bridge.json');i++)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,50);\nif(!fs.existsSync('/workspace/lux-browser/bridge.json'))throw new Error('Lux browser bridge did not become ready; inspect /workspace/outputs/browser/bridge.log');\n`;
  return {
    config: JSON.stringify({
      files,
      env: env.env || {},
      commands: env.setup_commands || [],
    }),
    bootstrap,
    instructions: `${request.agent.instructions}\nFirst run node /mnt/session/uploads/lux-bootstrap.cjs /mnt/session/uploads/lux-config.json exactly once to prepare the selected Lux tools and files. Read /workspace/outputs/browser/browser-startup.json; a failed setup is a blocker. Use node /workspace/lux-browser/bridge.cjs tools to discover the configured Lux browser tools, then node /workspace/lux-browser/bridge.cjs browser '<JSON arguments>' (or register_cleanup or verify_cleanup) to call them. This is the configured Lux browser MCP connection. Inspect the returned screenshot file with your image tool. Before shell commands that need saved credentials, source /workspace/lux-env.sh; never print it or copy credentials to outputs. All final artifacts must be under /workspace/outputs, which maps to /mnt/session/outputs. Return only JSON matching this schema: ${JSON.stringify(request.agent.text.format.schema)}`,
  };
}
