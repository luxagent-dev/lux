"use client";

import { useEffect, useRef, useState } from "react";
import { CheckIcon, CopyIcon } from "../web/icons.tsx";
import { blinkEye } from "./homepage-eye.tsx";
import styles from "./homepage.module.css";

// Says what Lux is because some agents can't open the site. Without that, Codex
// recommended other products with similar names.
const PROMPT =
  "Lux (luxagent.dev) finds bugs in web apps, APIs, MCP tools, and CLIs. See if it would be a good fit for anything I’m working on. If it is, what do you recommend setting up?";
const query = encodeURIComponent(PROMPT);

// Documented links that open an agent with the prompt filled in, not sent.
const AGENTS = [
  {
    id: "claude",
    name: "Claude Code",
    href: `claude-cli://open?q=${query}`,
    logo: "/model-providers/claude.svg",
    size: 20,
  },
  {
    id: "codex",
    name: "Codex",
    href: `codex://new?prompt=${query}`,
    logo: "/model-providers/openai-white.svg",
    // The file has wide margins, so this draws the mark as large as Claude's.
    size: 40,
  },
];

type Result = { control: string; ok: boolean };

export default function HomepageAsk() {
  const prompt = useRef<HTMLParagraphElement>(null);
  const [result, setResult] = useState<Result>();

  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => setResult(undefined), 2500);
    return () => clearTimeout(timer);
  }, [result]);

  // Agent links copy too: they do nothing when that agent isn't installed.
  async function copy(control: string) {
    try {
      await navigator.clipboard.writeText(PROMPT);
    } catch {
      if (prompt.current) getSelection()?.selectAllChildren(prompt.current);
      setResult({ control, ok: false });
      return;
    }
    setResult({ control, ok: true });
    blinkEye();
  }

  const copied = (control: string) =>
    result?.ok === true && result.control === control;

  return (
    <>
      <p className={styles.askCue}>Not sure if you need Lux? Ask your agent.</p>
      <div className={styles.ask} role="group" aria-label="Ask your agent">
        <div className={styles.askBox}>
          <p ref={prompt}>{PROMPT}</p>
          <button
            type="button"
            className={styles.askControl}
            data-copied={copied("copy") || undefined}
            aria-label="Copy prompt"
            aria-describedby="ask-copy-tip"
            onClick={() => void copy("copy")}
          >
            {copied("copy") ? <CheckIcon size={18} /> : <CopyIcon size={18} />}
            <Tip id="ask-copy-tip" copied={copied("copy")}>
              Copy prompt
            </Tip>
          </button>
        </div>
        <div className={styles.askOpen}>
          <span>Open in</span>
          {AGENTS.map(({ id, name, href, logo, size }) => (
            <a
              key={name}
              className={styles.askControl}
              data-copied={copied(name) || undefined}
              href={href}
              aria-label={`Open in ${name}`}
              aria-describedby={`ask-${id}-tip`}
              onClick={() => void copy(name)}
            >
              <img src={logo} alt="" width={size} height={size} />
              <Tip id={`ask-${id}-tip`} copied={copied(name)}>
                {name}
              </Tip>
            </a>
          ))}
        </div>
      </div>
      <span
        role="status"
        className={result?.ok === false ? styles.askFailed : styles.askStatus}
      >
        {result &&
          (result.ok
            ? "Prompt copied"
            : "Couldn’t copy. The prompt is selected.")}
      </span>
    </>
  );
}

function Tip({
  id,
  copied,
  children,
}: {
  id: string;
  copied: boolean;
  children: string;
}) {
  return (
    <span id={id} role="tooltip" className={styles.askTip}>
      {copied ? "Copied" : children}
    </span>
  );
}
