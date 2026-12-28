import type { CodeExcerpt, Finding } from "../src/domain.ts";
import { ExternalLink, FindingText } from "./finding-links.tsx";

function Excerpt({ path, startLine, endLine, text, url }: CodeExcerpt) {
  const lines = text.split("\n");
  return (
    <figure className="finding-code">
      <figcaption>
        <ExternalLink href={url}>
          {`${path}:${startLine}${endLine > startLine ? `-${endLine}` : ""}`}
        </ExternalLink>
      </figcaption>
      <pre>
        <code>
          {lines.map((line, index) => (
            <span key={index} data-line={startLine + index}>
              {line || " "}
              {"\n"}
            </span>
          ))}
        </code>
      </pre>
    </figure>
  );
}

/** Why the code is wrong, and the lines Lux read in the repository. */
export function FindingSource({
  finding,
}: {
  finding: Pick<Finding, "rootCause" | "sourceCode">;
}) {
  return (
    <>
      {finding.rootCause ? (
        <section>
          <h3>Root cause</h3>
          <p className="finding-cause">
            <FindingText text={finding.rootCause} />
          </p>
        </section>
      ) : null}
      {finding.sourceCode?.length ? (
        <section>
          <h3>Code</h3>
          {finding.sourceCode.map((excerpt) => (
            <Excerpt key={excerpt.url} {...excerpt} />
          ))}
        </section>
      ) : null}
    </>
  );
}
