// Failure cases: an unmocked test buys model work, a real key leaves the test
// process, or the guard breaks unrelated HTTP fixtures. Exercise the preload
// in a fresh Node process; this test never sends requests to OpenAI.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

test("offline tests block unmocked OpenAI work and preserve local HTTP", async () => {
  const result = await promisify(execFile)(
    process.execPath,
    [
      "--import",
      fileURLToPath(new URL("./offline-openai.ts", import.meta.url)),
      "--input-type=module",
      "-e",
      `
      import assert from 'node:assert/strict';
      import {createServer} from 'node:http';
      const response=await fetch('https://api.openai.com/v1/models/gpt-6.2-sol',{headers:{authorization:'Bearer never-send-this-key'}});
      assert.equal((await response.json()).id,'gpt-6.2-sol');
      await assert.rejects(fetch('https://api.openai.com/v1/agents/sessions',{method:'POST',headers:{authorization:'Bearer never-send-this-key'}}),/Offline tests/);
      await assert.rejects(fetch('https://api.anthropic.com/v1/sessions',{method:'POST'}),/Offline tests/);
      await assert.rejects(fetch('https://api.openai.com/v1/models/claude-sonnet-5-5'),/Offline tests/);
      await assert.rejects(fetch('https://api.vercel.com/v4/sandboxes',{method:'POST'}),/Offline tests/);
      const server=createServer(async(request,response)=>{let body='';for await(const chunk of request)body+=chunk;response.end(body||'local fixture')});
      await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
      try {
        const origin='http://127.0.0.1:'+server.address().port;
        assert.equal(await (await fetch(origin)).text(),'local fixture');
        assert.equal(await (await fetch(new Request(origin,{method:'POST',body:'keep-body'}))).text(),'keep-body');
      }
      finally { await new Promise(resolve=>server.close(resolve)); }
      console.log('No OpenAI traffic; local fixture passed.');
    `,
    ],
    { timeout: 10000 },
  );
  assert.match(result.stdout, /No OpenAI traffic/);
});
