import { readFileSync } from "node:fs";
import type { AgentsAPI } from "./provider.ts";
// This is configuration for the provider's standard agent, never a second agent
// loop. The same browser executor, evidence storage, and policy run on all hosts.
export function managedSandbox(
  request: ReturnType<AgentsAPI["vanillaRequest"]>,
  remoteBrowser = false,
  // Print the product's start page, so an exploring agent begins there.
  openStartPage = false,
) {
  const env = request.environment;
  // Without network access, Lux's browser has nothing to open.
  const codeOnly = env.network?.access === "disabled";
  remoteBrowser ||= codeOnly;
  const files = [
    ...(env.files || []).filter(
      (f) => !remoteBrowser || !f.path.startsWith("/workspace/lux-browser/"),
    ),
    ...(!remoteBrowser
      ? [
          {
            type: "inline" as const,
            path: "/workspace/lux-browser/bridge.cjs",
            data: readFileSync("dist/sandbox-browser-bridge.cjs").toString(
              "base64",
            ),
          },
          {
            type: "inline" as const,
            path: "/workspace/lux-browser/bridge-server.cjs",
            data: readFileSync(
              "dist/sandbox-browser-bridge-server.cjs",
            ).toString("base64"),
          },
        ]
      : []),
  ];
  const bootstrap = `const fs=require('node:fs'),cp=require('node:child_process');\nconst config=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));\nfs.mkdirSync('/workspace',{recursive:true});\nfs.mkdirSync('/mnt/session/outputs',{recursive:true});\nif(!fs.existsSync('/workspace/outputs'))fs.symlinkSync('/mnt/session/outputs','/workspace/outputs');\nfor(const f of config.files){fs.mkdirSync(require('node:path').dirname(f.path),{recursive:true});fs.writeFileSync(f.path,Buffer.from(f.data,'base64'),{mode:0o600});}\nObject.assign(process.env,config.env);\nfs.writeFileSync('/workspace/lux-env.sh',Object.entries(config.env).map(([k,v])=>'export '+k+'='+"'"+String(v).replaceAll("'","'\\\\''")+"'").join('\\n'),{mode:0o600});\nfor(const setup of config.commands)cp.execFileSync('/bin/sh',['-c',setup.command],{cwd:setup.cwd||'/workspace',env:process.env,stdio:'inherit',timeout:180000});\n${remoteBrowser ? "" : `if(config.bridgeMode!=='prepare'){const log=fs.openSync('/workspace/outputs/browser/bridge.log','a');\nconst child=cp.spawn(process.execPath,['/workspace/lux-browser/bridge.cjs',config.bridgeMode||'serve'],{detached:true,stdio:['ignore',log,log],env:process.env});child.unref();\nfor(let i=0;i<200&&!fs.existsSync('/workspace/lux-browser/bridge.json');i++)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,50);\nif(!fs.existsSync('/workspace/lux-browser/bridge.json'))throw new Error('Lux browser bridge did not become ready; inspect /workspace/outputs/browser/bridge.log');}\nif(config.openStartPage)try{cp.execFileSync(process.execPath,['/workspace/lux-browser/bridge.cjs','browser',JSON.stringify({action:'navigate',url:'/'})],{env:process.env,stdio:'inherit',timeout:65000});}catch{console.log('Lux could not open the start page. Continue with the browser tool.');}\n`}`;
  return {
    config: JSON.stringify({
      ...(openStartPage && !remoteBrowser ? { openStartPage } : {}),
      files,
      env: Object.fromEntries(
        Object.entries(env.env || {}).filter(
          ([k]) =>
            !remoteBrowser ||
            (!k.startsWith("LUX_BROWSER_") && !k.startsWith("PLAYWRIGHT_")),
        ),
      ),
      commands: (env.setup_commands || []).filter(
        (c) => !remoteBrowser || !c.command.includes("LUX_BROWSER_SETUP"),
      ),
    }),
    bootstrap,
    instructions: `${request.agent.instructions}\nFirst run node /mnt/session/uploads/lux-bootstrap.cjs /mnt/session/uploads/lux-config.json exactly once to prepare the selected Lux tools and files. ${openStartPage && !remoteBrowser ? "It also opens the product's start page in the Lux browser and prints it: begin testing from that page. " : ""}${codeOnly ? "Then read the code as described in the task." : remoteBrowser ? "Use the configured luxbrowser MCP browser, http_request, read_evidence, register_cleanup, and verify_cleanup tools. Browser screenshots arrive as tool images; their artifact paths refer to the isolated browser and are retained by Lux. Do not try to open browser artifact paths in this shell." : "Read /workspace/outputs/browser/browser-startup.json; a failed setup is a blocker. Use node /workspace/lux-browser/bridge.cjs tools to discover the configured Lux browser tools, then node /workspace/lux-browser/bridge.cjs browser '<JSON arguments>' (or http_request, read_evidence, register_cleanup, or verify_cleanup) to call them. This is the configured Lux browser MCP connection. When you already know the next steps, such as filling a form or pressing several buttons, run up to 10 of these commands joined with && in one shell command. A failed step stops the rest. Use separate commands when what you do next depends on what the page shows. Lux also saves each new browser screenshot as /workspace/screenshot.jpg. Open that file with your image tool in the same turn as the screenshot command, right after it."}${codeOnly ? "" : " Before shell commands that need saved credentials, source /workspace/lux-env.sh; never print it or copy credentials to outputs."} All final artifacts must be under /workspace/outputs, which maps to /mnt/session/outputs. Return only JSON matching this schema: ${JSON.stringify(request.agent.text.format.schema)}`,
  };
}
