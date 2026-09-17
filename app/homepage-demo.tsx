"use client";

import { useEffect, useState } from "react";
import { IconHalfDottedCirclePlayOutline18 as PlayIcon } from "nucleo-ui-essential-outline-18";
import styles from "./homepage.module.css";

const actions = [
  {
    title: "Navigate to https://docs.example.com",
    tool: "browser · navigate",
    target: "https://docs.example.com",
  },
  {
    title: "Inspect /guides/webhooks",
    tool: "browser · inspect",
    target: "/guides/webhooks",
  },
  {
    title: "Click “Verify signatures”",
    tool: "browser · click",
    target: "Verify signatures",
  },
  {
    title: "Reopen the link in a new session",
    tool: "browser · navigate",
    target: "/guides/webhooks/verify-signatures",
  },
  {
    title: "Inspect the 404 response",
    tool: "browser · inspect",
    target: "/guides/webhooks/verify-signatures",
  },
] as const;

const findingStep = actions.length;

export default function HomepageDemo() {
  const [step, setStep] = useState(-1);

  useEffect(() => {
    if (step < 0 || step >= findingStep) return;
    const timer = window.setTimeout(() => setStep(step + 1), 1400);
    return () => window.clearTimeout(timer);
  }, [step]);

  const start = () =>
    setStep(
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? findingStep
        : 0,
    );

  return (
    <section className={styles.demo} id="demo" aria-label="Example test run">
      <div
        className={`${styles.stage} ${step < 0 ? styles.composer : styles.reply}`}
      >
        {step < 0 ? (
          <>
            <p className={styles.promptText}>
              Find a bug on my docs site at <span>docs.example.com</span>
            </p>
            <div className={styles.stageActions}>
              <button
                className={`${styles.primaryButton} ${styles.playButton}`}
                type="button"
                aria-label="Run example"
                title="Run example"
                onClick={start}
              >
                <PlayIcon aria-hidden="true" />
              </button>
            </div>
          </>
        ) : (
          <>
            <div className={styles.agentIdentity}>
              <img src="/logo.png" width={22} height={22} alt="" />
              <span>Lux</span>
            </div>
            {step >= findingStep && (
              <div className={styles.finding}>
                <div className={styles.revealClip}>
                  <div className={styles.findingContent}>
                    <h2 className={styles.stageTitle}>
                      Webhook guide links to a missing page
                    </h2>
                    <p className={styles.stageBody}>
                      On <code>/guides/webhooks</code>, click “Verify
                      signatures.” It opens{" "}
                      <code>/guides/webhooks/verify-signatures</code>, which
                      returns 404.
                    </p>
                    <p className={styles.stageBody}>
                      Expected: the signature verification guide opens.
                    </p>
                    <div className={styles.stageActions}>
                      <button
                        className={styles.quietButton}
                        type="button"
                        onClick={start}
                      >
                        Run again
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}
            {/* Steps trace adapted from Beautiful UI ThinkingState:
                https://www.beautifului.dev/r/thinking-state.json */}
            <ol
              className={styles.chain}
              aria-label="Test actions, newest first"
              reversed
              aria-live="polite"
              aria-relevant="additions"
            >
              {actions
                .slice(0, Math.min(step + 1, findingStep))
                .reverse()
                .map((item) => (
                  <li
                    key={item.title}
                    className={styles.chainStep}
                    aria-current={item === actions[step] ? "step" : undefined}
                  >
                    <div className={styles.revealClip}>
                      <div className={styles.chainRow}>
                        <span
                          className={
                            item === actions[step]
                              ? styles.spinner
                              : styles.completedDot
                          }
                          aria-hidden="true"
                        />
                        <div className={styles.chainContent}>
                          <details className={styles.trace}>
                            <summary className={styles.thinkingTitle}>
                              <span
                                className={
                                  item === actions[step]
                                    ? styles.thinkingText
                                    : undefined
                                }
                              >
                                {item.title}
                              </span>
                            </summary>
                            <div className={styles.toolLine}>
                              <code>{item.tool}</code>
                              <code>{item.target}</code>
                            </div>
                          </details>
                        </div>
                      </div>
                    </div>
                  </li>
                ))}
            </ol>
          </>
        )}
      </div>
    </section>
  );
}
