import { useCallback, useState } from "react";
import type { CodeExcerpt, Finding } from "../src/domain.ts";
import { ExternalLink, FindingText } from "./finding-links.tsx";
import { PlaceholderRows } from "./loading.tsx";
import type { RequestFn } from "./model.ts";
import { ReadError, useRead } from "./read-error.tsx";

function Excerpt({ path, startLine, endLine, text, url }: CodeExcerpt) {
  return (
    <figure className="finding-code">
      <figcaption>
        <ExternalLink href={url}>
          {`${path}:${startLine}${endLine > startLine ? `-${endLine}` : ""}`}
        </ExternalLink>
      </figcaption>
      {text === undefined ? null : (
        <pre>
          <code>
            {text.split("\n").map((line, index) => (
              <span key={index} data-line={startLine + index}>
                {line || " "}
                {"\n"}
              </span>
            ))}
          </code>
        </pre>
      )}
    </figure>
  );
}

type PrivateCode = {
  excerpts: { url: string; text: string }[];
  /** Why the lines can't be shown. */
  unavailable?: string;
};

/** The lines of a private repository, which Lux keeps apart from the finding. */
function PrivateExcerpts({
  id,
  excerpts,
  request,
}: {
  id: string;
  excerpts: CodeExcerpt[];
  request: RequestFn;
}) {
  const [code, setCode] = useState<PrivateCode>();
  const read = useCallback(
    async (signal: AbortSignal) => {
      const found = await request<PrivateCode>(`/api/findings/${id}/code`);
      if (!signal.aborted) setCode(found);
    },
    [id, request],
  );
  const error = useRead(read, "Could not load the code.");
  if (error) return <ReadError {...error} />;
  if (!code) return <PlaceholderRows label="Loading code" />;
  return (
    <>
      {code.unavailable ? <p className="hint">{code.unavailable}</p> : null}
      {excerpts.map((excerpt) => (
        <Excerpt
          key={excerpt.url}
          {...excerpt}
          text={code.excerpts.find(({ url }) => url === excerpt.url)?.text}
        />
      ))}
    </>
  );
}

/** Why the code is wrong, and the lines Lux read in the repository. */
export function FindingSource({
  finding,
  request,
}: {
  finding: Pick<Finding, "id" | "rootCause" | "sourceCode">;
  request: RequestFn;
}) {
  const { sourceCode } = finding;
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
      {sourceCode?.length ? (
        <section>
          <h3>Code</h3>
          {sourceCode.some((excerpt) => excerpt.text === undefined) ? (
            <PrivateExcerpts
              key={finding.id}
              id={finding.id}
              excerpts={sourceCode}
              request={request}
            />
          ) : (
            sourceCode.map((excerpt) => (
              <Excerpt key={excerpt.url} {...excerpt} />
            ))
          )}
        </section>
      ) : null}
    </>
  );
}
