import type { ReactElement } from "react";
import Markdown, { type Components } from "react-markdown";
import { CodeBlock } from "./code-block";
import styles from "./evidence.module.css";

const components: Components = {
  pre({ node }) {
    const code = node?.children[0];
    if (code?.type !== "element") return null;
    const child = code.children[0];
    const text = child?.type === "text" ? child.value.trimEnd() : "";
    const language = String(code.properties.className);
    const meta = String((code.data as { meta?: string } | undefined)?.meta);
    const mark = (name: string) =>
      new RegExp(`${name}="([^"]*)"`).exec(meta)?.[1];
    return (
      <CodeBlock
        code={text}
        kind={
          language.includes("language-text")
            ? "prompt"
            : language.includes("language-bash")
              ? "command"
              : "example"
        }
        wrong={mark("wrong")}
        right={mark("right")}
      />
    );
  },
  // A picture's title gives its size when it isn't a whole screen.
  img({ src, alt, title }) {
    const [width, height] = (title ?? "1120x700").split("x").map(Number);
    return (
      <img
        src={src as string}
        alt={alt}
        width={width}
        height={height}
        loading="lazy"
      />
    );
  },
};

export function Prose({
  children,
  className = styles.prose,
}: {
  children: string;
  className?: string;
}): ReactElement {
  return (
    <div className={className}>
      <Markdown components={components}>{children}</Markdown>
    </div>
  );
}
