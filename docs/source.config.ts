import { defineConfig } from "fumadocs-mdx/config";

// Code has one color, as on luxagent.dev, so it needs no highlighter.
export default defineConfig({
  mdxOptions: { rehypeCodeOptions: false },
});
