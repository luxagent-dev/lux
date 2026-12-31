import type { ReactNode } from "react";
import { SeverityMark } from "../../web/severity-mark.tsx";
import { ActionLink } from "./action-link.tsx";
import {
  features,
  type CodeFile,
  type CodeRow,
  type Outcome,
} from "./content/features.ts";
import { Icon } from "./icons.tsx";
import { levelOf } from "./severity-level.ts";
import { SectionHeading } from "./ui.tsx";

/*
 * One bug on the left, and its draft fix with the new test on the right. The rows of both sides line
 * up, so what the same request gets back can be read across.
 */

// Both links point to #console. Remember which one was clicked even before
// React attaches its handlers. The console consumes the choice in takeAskedView.
// While React starts, it stops clicks at the document, so listen on the window.
const rememberView = `window.addEventListener("click", event => {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const link = event.target.closest("a[data-console-view]");
  if (link) document.documentElement.dataset.askedView = link.dataset.consoleView;
}, true);`;

const { bug, fix } = features;
const SAYS: Record<CodeRow["sign"], string> = {
  "-": "removed: ",
  "+": "added: ",
  "!": "the bug: ",
  " ": "",
};

function File({ file, mark }: { file: CodeFile; mark?: string }) {
  return (
    <figure className="bug-file">
      <figcaption>
        {file.path}
        {file.passed && (
          <span className="bug-state">
            <Icon name="check" className="size-[1.25rem]" stroke={2.2} />
            {file.passed}
          </span>
        )}
      </figcaption>
      <pre>
        {file.rows.map(({ at, sign, text }, i) => (
          <code key={i} className="bug-line" data-sign={sign}>
            <span aria-hidden="true">{at}</span>
            <span aria-hidden="true">
              {sign === "-" ? "−" : sign === "+" ? "+" : ""}
            </span>
            <span>
              {SAYS[sign] && <span className="sr-only">{SAYS[sign]}</span>}
              {text}
            </span>
            {sign === "!" && <span className="bug-mark">{mark}</span>}
          </code>
        ))}
      </pre>
    </figure>
  );
}

function Result({ of, good }: { of: Outcome; good?: boolean }) {
  return (
    <div className="bug-result" data-good={good || undefined}>
      <p>
        <code>{of.request}</code>
        <code>{of.status}</code>
      </p>
      <p className="serif">{of.means}</p>
    </div>
  );
}

function Head({ children }: { children: ReactNode }) {
  return <div className="bug-head">{children}</div>;
}

export function Features() {
  return (
    <section
      id="features"
      aria-label="Features"
      className="border-t border-[#1b1b1b] py-20 lg:py-[7.5rem]"
    >
      <script dangerouslySetInnerHTML={{ __html: rememberView }} />
      <div className="wide">
        <SectionHeading
          heading={features.heading}
          layout="left"
          className="wide-title mb-10 lg:mb-14"
        />
        <div className="bug">
          <div className="bug-side">
            <Head>
              <ActionLink to={bug.link}>{bug.link.label}</ActionLink>
              <code>{bug.id}</code>
              <span className="bug-severity">
                <SeverityMark level={levelOf(bug.severity)} />
              </span>
            </Head>
            {bug.files.map((file) => (
              <File key={file.path} file={file} mark={bug.mark} />
            ))}
            <Result of={bug.result} />
          </div>
          <div className="bug-side">
            <Head>
              <ActionLink to={fix.link}>{fix.link.label}</ActionLink>
              <code>{fix.id}</code>
              <span className="bug-state" data-draft="">
                <Icon name="draft" className="size-[1.25rem]" />
                {fix.state}
              </span>
            </Head>
            {fix.files.map((file) => (
              <File key={file.path} file={file} />
            ))}
            <Result of={fix.result} good />
          </div>
        </div>
      </div>
    </section>
  );
}
