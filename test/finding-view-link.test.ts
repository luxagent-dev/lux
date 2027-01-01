// Failures: a filter is written into a list's address that the reader refuses,
// so Back, reload or a shared link shows an error instead of the list.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  findingViewHash,
  findingViewLocation,
  findingViewQuerySchema,
} from "../src/finding-view-inputs.ts";

test("every on or off filter survives its own address", () => {
  const defaults = findingViewQuerySchema.parse({});
  const switches = Object.entries(defaults)
    .filter(([, value]) => typeof value === "boolean")
    .map(([name]) => name);
  assert(switches.includes("assignedToMe"));
  for (const name of switches) {
    const query = findingViewQuerySchema.parse({ [name]: true });
    assert.deepEqual(findingViewLocation(findingViewHash(query, "acme")), {
      query,
      workspaceOwner: "acme",
    });
  }
});

test("several repositories survive their own address", async (t) => {
  const { projectsInAddress } = await import("../web/finding-view-memory.ts");
  const projectIds = [crypto.randomUUID(), crypto.randomUUID()];
  const query = findingViewQuerySchema.parse({ projectIds });
  const hash = findingViewHash(query, "acme");
  assert.deepEqual(findingViewLocation(hash), {
    query,
    workspaceOwner: "acme",
  });
  const url = new URL("https://example.test/" + hash);
  Object.assign(globalThis, { location: url, window: { location: url } });
  t.after(() => {
    Reflect.deleteProperty(globalThis, "window");
    Reflect.deleteProperty(globalThis, "location");
  });
  assert.equal(projectsInAddress(), projectIds.join(","));
  url.hash = "#findings?projectIds=" + projectIds[0] + ",broken";
  assert.equal(projectsInAddress(), "");
  assert.throws(() => findingViewLocation(url.hash));
});

test("choosing the open project repairs a broken time zone", async (t) => {
  const { openFindingsRoute, projectHref } =
    await import("../web/finding-view-memory.ts");
  const project = { id: crypto.randomUUID() };
  const url = new URL(projectHref(project.id), "https://example.test");
  Object.assign(globalThis, { location: url, window: { location: url } });
  t.after(() => {
    Reflect.deleteProperty(globalThis, "window");
    Reflect.deleteProperty(globalThis, "location");
  });
  assert.equal(openFindingsRoute(project), url.hash.slice(1));
  const initial = url.hash;
  for (const zone of ["Asia/Tokyo", "America/Chicago"]) {
    url.hash = initial + "&timeZone=" + encodeURIComponent(zone);
    assert.equal(openFindingsRoute(project), url.hash.slice(1));
  }
  for (const damaged of [
    "Invalid/City",
    "UTC&timeZone=Invalid/City",
    "UTC?timeZone=Invalid/City",
    "UTC?broken",
    "UTC&timeZone=Asia/Tokyo",
  ]) {
    url.hash = initial + "&timeZone=" + damaged;
    if (damaged === "Invalid/City" || damaged === "UTC&timeZone=Invalid/City")
      assert.throws(() => findingViewLocation(url.hash));
    const route = openFindingsRoute(project);
    assert.notEqual(route, url.hash.slice(1), damaged);
    const repaired = findingViewLocation("#" + route);
    assert.equal(repaired?.query.projectId, project.id);
    assert.equal(
      repaired?.query.timeZone,
      Intl.DateTimeFormat().resolvedOptions().timeZone,
    );
    assert.deepEqual(
      new URLSearchParams(route.slice(route.indexOf("?") + 1)).getAll(
        "timeZone",
      ),
      [Intl.DateTimeFormat().resolvedOptions().timeZone],
    );
  }
});
