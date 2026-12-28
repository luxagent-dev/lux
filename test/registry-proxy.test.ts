// Failures: an install reaches a private or cloud metadata address, or any host
// but the npm registry; or the registry itself is refused.
import test from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { once } from "node:events";
import type { AddressInfo, Socket } from "node:net";
import type { lookup } from "node:dns/promises";
import { registryProxy, isPrivateAddress } from "../src/registry-proxy.ts";

test("installs only reach the npm registry", async () => {
  for (const address of [
    "127.0.0.1",
    "10.1.2.3",
    "100.100.100.200",
    "169.254.169.254",
    "172.20.0.1",
    "192.168.1.1",
    "0.0.0.0",
    "::1",
    "::ffff:169.254.169.254",
    "::ffff:10.0.0.1",
    "fd00:ec2::254",
    "fe80::1",
    "64:ff9b::a9fe:a9fe",
  ])
    assert.equal(isPrivateAddress(address), true, address);
  for (const address of ["104.16.0.35", "8.8.8.8", "2606:4700::6810:23"])
    assert.equal(isPrivateAddress(address), false, address);

  const asked: string[] = [];
  const resolve = (async (host: string) => {
    asked.push(host);
    return { address: "169.254.169.254", family: 4 };
  }) as unknown as typeof lookup;
  const proxy = registryProxy(resolve).listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const { port } = proxy.address() as AddressInfo;
  const saved = ["HTTPS_PROXY", "https_proxy"].map((name) => {
    const value = process.env[name];
    delete process.env[name];
    return [name, value] as const;
  });
  const status = async (path: string) => {
    const sent = request({ port, method: "CONNECT", path }).end();
    const [response, socket] = (await once(sent, "connect")) as [
      { statusCode: number },
      Socket,
    ];
    socket.destroy();
    return response.statusCode;
  };
  try {
    for (const target of [
      "169.254.169.254:80",
      "10.0.0.1:443",
      "example.com:443",
      "registry.npmjs.org:80",
      "registry.npmjs.org.example.com:443",
    ])
      assert.equal(await status(target), 403, target);
    assert.deepEqual(asked, [], "Other hosts are not even looked up");
    // A registry name that points inside is refused as well.
    assert.equal(await status("registry.npmjs.org:443"), 403);
    assert.deepEqual(asked, ["registry.npmjs.org"]);
  } finally {
    for (const [name, value] of saved)
      if (value !== undefined) process.env[name] = value;
    proxy.close();
  }
});
