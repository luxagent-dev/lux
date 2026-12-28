import type { CodeExcerpt, Finding } from "../src/domain.ts";
import { fixTestResult, reproductionResult } from "../src/test-result-copy.ts";
import { ExternalLink, FindingText } from "./finding-links.tsx";
import { Collapsible } from "./ui.tsx";

function CodeLines({ text, startLine }: { text: string; startLine: number }) {
  return (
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
  );
}

function Excerpt({ path, startLine, endLine, text, url }: CodeExcerpt) {
  return (
    <figure className="finding-code">
      <figcaption>
        <ExternalLink href={url}>
          {`${path}:${startLine}${endLine > startLine ? `-${endLine}` : ""}`}
        </ExternalLink>
      </figcaption>
      <CodeLines text={text} startLine={startLine} />
    </figure>
  );
}

function More({
  label,
  caption,
  text,
}: {
  label: string;
  caption: string;
  text: string;
}) {
  return (
    <Collapsible.Root>
      <Collapsible.DefaultTrigger>{label}</Collapsible.DefaultTrigger>
      <Collapsible.DefaultPanel>
        <figure className="finding-code">
          <figcaption>{caption}</figcaption>
          <CodeLines text={text.trimEnd()} startLine={1} />
        </figure>
      </Collapsible.DefaultPanel>
    </Collapsible.Root>
  );
}

/** What a test showed about the bug, and separately about a fix. */
function FindingTests({
  finding,
}: {
  finding: Pick<Finding, "reproduction" | "fixTest">;
}) {
  const { reproduction, fixTest } = finding;
  const test = reproduction?.test;
  return (
    <>
      {[
        {
          title: "Test of the bug",
          result: reproductionResult(finding),
          output: reproduction?.output,
          test,
        },
        {
          title: "Test of the fix",
          result: fixTestResult(finding),
          output: fixTest?.output,
          needed: fixTest?.setupChange,
        },
      ].map(({ title, result, output, test: shown, needed }) =>
        result ? (
          <section key={title}>
            <h3>{title}</h3>
            <p className="finding-cause">
              <FindingText text={result.text} />
            </p>
            {needed ? (
              <p className="finding-cause">
                <FindingText text={`The fix also needs this: ${needed}`} />
              </p>
            ) : null}
            {shown ? (
              <More label="Test" caption={shown.path} text={shown.content} />
            ) : null}
            {output || result.details ? (
              <More
                label="Output"
                caption={test ? `${test.runner} ${test.path}` : "Install"}
                text={output || result.details}
              />
            ) : null}
          </section>
        ) : null,
      )}
    </>
  );
}

/** Why the code is wrong, the lines Lux read, and what tests showed. */
export function FindingSource({
  finding,
}: {
  finding: Pick<
    Finding,
    "rootCause" | "sourceCode" | "reproduction" | "fixTest"
  >;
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
      <FindingTests finding={finding} />
    </>
  );
}
