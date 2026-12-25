// Failure cases: a hash that opens another page leaves the server's Findings
// visible while the dashboard starts, or one that opens Findings hides it.
import assert from "node:assert/strict";
import test from "node:test";
import { otherPageHash, routeFromHash } from "../web/model.ts";

test("only the hashes of other pages are marked as other pages", () => {
  const names =
    "agents runs findings reviews checks usage new-workspace workspace feed home agent run finding check logs console top nothing agentsx".split(
      " ",
    );
  for (const name of ["", ...names])
    for (const rest of ["", "/", "/one", "/one/two", "?a=b", "/?a=b", "/one?a"])
      assert.equal(
        otherPageHash.test(`#${name}${rest}`),
        routeFromHash(`#${name}${rest}`).name !== "findings",
        `#${name}${rest}`,
      );
});
