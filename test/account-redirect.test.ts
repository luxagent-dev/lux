// Long tracking parameters can make sign-in discard a valid invitation.
import assert from "node:assert/strict";
import test from "node:test";
import { homeReturnPath, safeAuthRedirect } from "../app/auth-redirect.ts";

const invite = "workspaceInvite=" + "x".repeat(43);
const tracking = "utm_source=" + "a".repeat(2048);

test("sign-in keeps just the invitation when tracking makes the path too long", () => {
  const path = homeReturnPath(`?${tracking}&${invite}`);
  assert.equal(safeAuthRedirect(path), `/?${invite}`);
  assert.equal(
    homeReturnPath(`?findingInvite=x&${tracking}`),
    "/?findingInvite=x",
  );
  assert.equal(homeReturnPath(`?${invite}&via=email`), `/?${invite}&via=email`);
  assert.equal(homeReturnPath("?workspaceInvite=" + "a".repeat(2048)), "/");
  assert.equal(homeReturnPath(`?${tracking}`), "/");
});

test("sign-in refuses outside, protocol-relative and oversized return addresses", () => {
  for (const path of [
    `https://outside.test/?${invite}`,
    `//outside.test/?${invite}`,
    `/\\outside.test/?${invite}`,
    `/?${tracking}&${invite}`,
    "/" + "a".repeat(2048),
  ])
    assert.equal(safeAuthRedirect(path), "/");
});
