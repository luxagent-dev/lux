// Failures: an absent optional batch flag blocks legacy submission, an enabled
// batch flag admits an ordinary branch, or an access failure silently admits it.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

for (const mode of ["absent", "enabled", "inaccessible"])
  test(`queue submission handles an ${mode} batch setting`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "lux-queue-submit-"));
    await writeFile(
      join(dir, "transport.mjs"),
      `
      import child from 'node:child_process';
      import {syncBuiltinESMExports} from 'node:module';
      import {writeFileSync} from 'node:fs';
      child.execFileSync=(command,args)=>{
        if(command!=='gh')throw Error('Unexpected command');
        if(args[0]==='pr'&&args[1]==='view')return JSON.stringify({baseRefName:'main',headRefName:'feature',headRefOid:'b'.repeat(40),isDraft:false});
        if(args[0]==='variable'&&args[1]==='list'){
          if(${JSON.stringify(mode)}==='inaccessible')throw Error('Access denied');
          return JSON.stringify(${mode === "enabled" ? '[{name:"LUX_BATCH_RELEASE_ENABLED",value:"true"}]' : "[]"});
        }
        if(args[0]==='api')throw Error('Optional variable not found (HTTP 404)');
        if(args[0]==='pr'&&args[1]==='edit'){writeFileSync('submitted.json',JSON.stringify(args));return '';}
        throw Error('Unexpected gh arguments '+JSON.stringify(args));
      };
      syncBuiltinESMExports();
    `,
    );
    try {
      const run = promisify(execFile)(
        process.execPath,
        [
          "--import",
          join(dir, "transport.mjs"),
          new URL("../scripts/queue.mjs", import.meta.url).pathname,
          "submit",
          "10",
        ],
        {
          cwd: dir,
          env: { ...process.env, LUX_BATCH_RELEASE_ENABLED: "" },
          timeout: 10000,
        },
      );
      if (mode === "absent") {
        await run;
        const args = JSON.parse(
          await readFile(join(dir, "submitted.json"), "utf8"),
        );
        assert(args.includes("queue:ready"));
      } else {
        await assert.rejects(
          run,
          mode === "enabled"
            ? /Open development pull requests/
            : /Access denied/,
        );
        await assert.rejects(readFile(join(dir, "submitted.json")), {
          code: "ENOENT",
        });
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
