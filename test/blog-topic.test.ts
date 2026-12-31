import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import Page from "../app/(public)/blog/topic/[topic]/page.tsx";
import { readPosts, readTopics } from "../app/blog.ts";

test("a blog topic page reads each post once", async (t) => {
  const posts = readPosts();
  const [topic] = readTopics(posts);
  assert.ok(topic);
  const reads = t.mock.method(fs, "readFileSync");
  syncBuiltinESMExports();
  t.after(() => {
    reads.mock.restore();
    syncBuiltinESMExports();
  });
  const page = await Page({ params: Promise.resolve({ topic: topic.slug }) });
  assert.deepEqual(page.props, {
    topic: topic.name,
    posts: posts.filter((post) => post.topic === topic.name),
  });
  const directory = join(process.cwd(), "content/blog");
  assert.deepEqual(
    reads.mock.calls
      .map((call) => String(call.arguments[0]))
      .filter((file) => file.startsWith(directory) && file.endsWith(".md"))
      .sort(),
    posts.map(({ slug }) => join(directory, `${slug}.md`)).sort(),
  );
});
