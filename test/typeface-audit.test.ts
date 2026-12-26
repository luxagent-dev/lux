// Failure cases: a real font that failed, never loaded or lost one of its
// files passes because its stand-in is ignored; one font's stand-in is ignored
// because another font loaded; another finding is dropped; or a stand-in the
// computer lacks fails a page whose real font loaded.
import assert from "node:assert/strict";
import test from "node:test";
import { withoutStandIns } from "./typeface-audit.ts";

const failed = (family: string) => ({
  rule: "font-loading",
  actual: `failed font ${family}`,
});
const face = (family: string, status: string) => ({ family, status });

test("a failed stand-in is ignored only when its real font loaded", () => {
  const standIn = [failed("ui Fallback")];
  const left = (...faces: { family: string; status: string }[]) =>
    withoutStandIns(standIn, [face("ui Fallback", "error"), ...faces]);
  assert.deepEqual(left(face("ui", "loaded")), []);
  assert.deepEqual(left(face("ui", "loaded"), face("ui", "unloaded")), []);
  for (const faces of [
    [],
    [face("ui", "error")],
    [face("ui", "unloaded")],
    [face("ui", "loading")],
    [face("ui", "loaded"), face("ui", "error")],
    [face("sans", "loaded")],
  ])
    assert.deepEqual(left(...faces), standIn, JSON.stringify(faces));
});

test("a failed real font and every other finding stay", () => {
  const findings = [
    failed("ui"),
    failed("Fallback"),
    { rule: "font-family", actual: "failed font ui Fallback" },
  ];
  const faces = [face("ui", "loaded"), face("Fallback", "loaded")];
  assert.deepEqual(withoutStandIns(findings, faces), findings);
});
