import { defineConfig } from "fumadocs-mdx/config";

type Node = {
  type: string;
  meta?: string | null;
  data?: { hProperties?: Record<string, string> };
  children?: Node[];
};

/** Hands the title and the marked lines of a code block to components/code.tsx:
    ```json title="Response" {2-3} */
function codeOptions() {
  const walk = (node: Node) => {
    if (node.type === "code" && node.meta) {
      const title = /title="([^"]+)"/.exec(node.meta)?.[1];
      const lines = /\{([\d,-]+)\}/.exec(node.meta)?.[1];
      node.data = {
        ...node.data,
        hProperties: {
          ...node.data?.hProperties,
          ...(title ? { "data-title": title } : {}),
          ...(lines ? { "data-lines": lines } : {}),
        },
      };
    }
    node.children?.forEach(walk);
  };
  return walk;
}

// lib/code.ts colors the code, with the few colors of the docs.
export default defineConfig({
  mdxOptions: { rehypeCodeOptions: false, remarkPlugins: [codeOptions] },
});
