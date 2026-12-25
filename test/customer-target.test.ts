// The acceptance target must require login, expose a real persistence defect,
// preserve correct fields, isolate sessions, and permit independently checked cleanup.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createCustomerTarget } from "./customer-target.ts";

test("the customer acceptance target exposes authenticated persistence and cleanup", async () => {
  const target = await createCustomerTarget();
  try {
    const request = (
      path: string,
      method = "GET",
      input?: unknown,
      cookie?: string,
    ) =>
      fetch(target.origin + path, {
        method,
        headers: {
          ...(cookie ? { cookie } : {}),
          ...(input ? { "content-type": "application/json" } : {}),
        },
        ...(input ? { body: JSON.stringify(input) } : {}),
      });
    assert.equal((await request("/api/addresses")).status, 401);
    assert.equal(
      (
        await request("/api/login", "POST", {
          ...target.login,
          password: "incorrect",
        })
      ).status,
      401,
    );
    const session = await request("/api/login", "POST", target.login);
    assert.equal(session.status, 200);
    const cookie = session.headers.get("set-cookie")!.split(";")[0]!;
    assert.match(session.headers.get("set-cookie")!, /HttpOnly/);
    const created = await request(
      "/api/addresses",
      "POST",
      { street: "10 Main Street", apartment: "4B" },
      cookie,
    );
    const address = await created.json();
    assert.equal(created.status, 201);
    const saved = await (
      await request(`/api/addresses/${address.id}`, "GET", undefined, cookie)
    ).json();
    assert.equal(saved.street, "10 Main Street");
    assert.equal(saved.apartment, "");
    const second = await request("/api/login", "POST", target.login);
    const otherCookie = second.headers.get("set-cookie")!.split(";")[0]!;
    assert.equal(
      (
        await request(
          `/api/addresses/${address.id}`,
          "GET",
          undefined,
          otherCookie,
        )
      ).status,
      404,
    );
    assert.equal(
      (
        await request(
          `/api/addresses/${address.id}`,
          "DELETE",
          undefined,
          cookie,
        )
      ).status,
      204,
    );
    assert.equal(
      (await request(`/api/addresses/${address.id}`, "GET", undefined, cookie))
        .status,
      404,
    );
    target.setBug(false);
    const correct = await (
      await request(
        "/api/addresses",
        "POST",
        { street: "10 Main Street", apartment: "4B" },
        cookie,
      )
    ).json();
    assert.equal(
      (
        await (
          await request(
            `/api/addresses/${correct.id}`,
            "GET",
            undefined,
            cookie,
          )
        ).json()
      ).apartment,
      "4B",
    );
    await request(`/api/addresses/${correct.id}`, "DELETE", undefined, cookie);
    await mkdir("test-results/readiness-f07-target", { recursive: true });
    await writeFile(
      "test-results/readiness-f07-target/receipt.json",
      JSON.stringify(
        {
          passed: true,
          authenticated: true,
          defect: "Apartment is omitted from saved addresses",
          correctControl: "Street persists",
          sessionsIsolated: true,
          fixedVariantVerified: true,
          cleanupVerified: true,
        },
        null,
        2,
      ),
    );
  } finally {
    await target.close();
  }
});

test("customer acceptance resources have explicit bounds", async () => {
  const target = await createCustomerTarget();
  try {
    for (let index = 0; index < 100; index++) {
      const response = await fetch(target.origin + "/api/login", {
        method: "POST",
        body: JSON.stringify(target.login),
      });
      assert.equal(response.status, 200);
      await response.arrayBuffer();
    }
    const rejected = await fetch(target.origin + "/api/login", {
      method: "POST",
      body: JSON.stringify(target.login),
    });
    assert.equal(rejected.status, 429);
    await rejected.arrayBuffer();
    assert(target.requests.length <= 1000);
  } finally {
    await target.close();
  }
});
