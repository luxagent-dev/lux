import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("HTTPS and hosted control honor proxies, address checks, and TLS hostnames", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-tls-"));
  const certificate = join(directory, "certificate.pem"),
    key = join(directory, "key.pem");
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        key,
        "-out",
        certificate,
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=DNS:localhost",
      ],
      { stdio: "ignore" },
    );
    execFileSync(
      process.execPath,
      [
        "--dns-result-order=ipv4first",
        "--input-type=module",
        "-e",
        `
      import assert from 'node:assert/strict';
      import {readFileSync} from 'node:fs';
      import {createServer} from 'node:https';
      import {safeRequest} from './src/network.ts';
      const server=createServer({key:readFileSync(process.env.LUX_TLS_KEY),cert:readFileSync(process.env.NODE_EXTRA_CA_CERTS)},(_req,res)=>res.end('verified'));
      await new Promise(done=>server.listen(0,'127.0.0.1',done));
      try {
        const port=server.address().port;
        assert.equal((await safeRequest('https://localhost:'+port,{allowLocal:true})).status,200);
        await assert.rejects(()=>safeRequest('https://127.0.0.1:'+port,{allowLocal:true}),error=>error.cause?.code==='ERR_TLS_CERT_ALTNAME_INVALID');
      } finally {await new Promise(done=>server.close(done));}
    `,
      ],
      {
        env: {
          ...process.env,
          LUX_RUNTIME: "hosted",
          NODE_EXTRA_CA_CERTS: certificate,
          LUX_TLS_KEY: key,
        },
        timeout: 20000,
        stdio: "pipe",
      },
    );
    execFileSync(
      process.execPath,
      ["--dns-result-order=ipv4first", "test/network-proxy-fixture.ts"],
      {
        env: {
          ...process.env,
          LUX_RUNTIME: "hosted",
          NODE_EXTRA_CA_CERTS: certificate,
          LUX_TLS_KEY: key,
        },
        timeout: 20000,
        stdio: "pipe",
      },
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
