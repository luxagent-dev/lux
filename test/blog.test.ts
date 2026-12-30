import assert from "node:assert/strict";
import { test } from "node:test";
import { readTopics } from "../app/blog.ts";

test("blog topics follow the supplied posts in first appearance order", () => {
  const posts = [
    { topic: "Release notes" },
    { topic: "Case studies" },
    { topic: "Release notes" },
  ];
  assert.deepEqual(readTopics(posts), [
    { name: "Release notes", slug: "release-notes", ofAll: false },
    { name: "Case studies", slug: "case-studies", ofAll: false },
  ]);
  assert.deepEqual(readTopics(posts.slice(0, 1)), [
    { name: "Release notes", slug: "release-notes", ofAll: true },
  ]);
});
