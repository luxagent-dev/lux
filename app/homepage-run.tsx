"use client";

import { useEffect, useRef, useState } from "react";
import styles from "./homepage.module.css";

const origin = "https://staging.example.com";
const steps = [
  {
    phase: "ready",
    status: "Ready",
    path: "/login",
    screen: "login",
    email: "",
    passwordFilled: false,
    activity: "",
    actions: 0,
    finding: "hidden",
  },
  {
    phase: "exploring",
    status: "Exploring",
    path: "/login",
    screen: "login",
    email: "",
    passwordFilled: false,
    activity: "Opened the login page.",
    actions: 3,
    finding: "hidden",
  },
  {
    phase: "exploring",
    status: "Exploring",
    path: "/login",
    screen: "login",
    email: "customer@example.com",
    passwordFilled: true,
    activity: "Signed in with the test account.",
    actions: 8,
    finding: "hidden",
  },
  {
    phase: "exploring",
    status: "Exploring",
    path: "/account/password",
    screen: "password",
    email: "customer@example.com",
    passwordFilled: true,
    activity: "Submitted a password change.",
    actions: 14,
    finding: "hidden",
  },
  {
    phase: "exploring",
    status: "Exploring",
    path: "/login",
    screen: "login",
    email: "customer@example.com",
    passwordFilled: true,
    activity: "Signed in again with the previous password.",
    actions: 19,
    finding: "hidden",
  },
  {
    phase: "exploring",
    status: "Exploring",
    path: "/account",
    screen: "welcome",
    email: "customer@example.com",
    passwordFilled: true,
    activity:
      "Finding awaiting verification: Password reset still accepts the previous password.",
    actions: 21,
    finding: "candidate",
  },
  {
    phase: "verifying",
    status: "Verifying",
    path: "/login",
    screen: "login",
    email: "",
    passwordFilled: false,
    activity: "Started an independent verifier with a new session.",
    actions: 22,
    finding: "candidate",
  },
  {
    phase: "verifying",
    status: "Verifying",
    path: "/account",
    screen: "welcome",
    email: "customer@example.com",
    passwordFilled: true,
    activity: "The verifier reproduced the same failure.",
    actions: 28,
    finding: "candidate",
  },
  {
    phase: "confirmed",
    status: "Confirmed",
    path: "/account",
    screen: "welcome",
    email: "customer@example.com",
    passwordFilled: true,
    activity:
      "Finding confirmed: Password reset still accepts the previous password.",
    actions: 28,
    finding: "confirmed",
  },
] as const;

type Scene = (typeof steps)[number];
const lastIndex = steps.length - 1;

function sceneAt(index: number): Scene {
  const clamped = Math.min(Math.max(index, 0), lastIndex);
  const scene = steps[clamped];
  if (scene) return scene;
  return steps[0] as Scene;
}

export function HomepageStory() {
  const runRef = useRef<HTMLElement>(null);
  const played = useRef(false);
  const [step, setStep] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [evidence, setEvidence] = useState<"screenshot" | "network">(
    "screenshot",
  );
  const scene = sceneAt(step);
  const activity = steps
    .slice(1, step + 1)
    .map((item) => item.activity)
    .filter(Boolean);
  const complete = step >= lastIndex;
  const paused = !playing && step > 0 && !complete;

  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setStep(lastIndex);
      played.current = true;
    }
  }, []);

  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const node = runRef.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting || played.current) return;
        played.current = true;
        setPlaying(true);
      },
      { threshold: 0.35 },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!playing || complete) {
      if (complete) setPlaying(false);
      return;
    }
    const timer = window.setTimeout(
      () => setStep((current) => current + 1),
      1300,
    );
    return () => window.clearTimeout(timer);
  }, [playing, step, complete]);

  const watch = () => {
    played.current = true;
    setEvidence("screenshot");
    setStep(1);
    setPlaying(true);
  };

  const replay = () => {
    played.current = true;
    setEvidence("screenshot");
    setStep(0);
    setPlaying(true);
  };

  return (
    <>
      <section
        className={styles.card}
        id="how-it-works"
        aria-labelledby="workflow-title"
        ref={runRef}
      >
        <h2 id="workflow-title">How it works</h2>
        <p className={styles.intro}>
          This is a recorded run. Give Lux a URL and a task, then review the
          bugs it can prove.
        </p>
        <dl className={styles.assignment}>
          <div className={styles.assignmentItem}>
            <dt>Application URL</dt>
            <dd>{origin}</dd>
          </div>
          <div className={styles.assignmentItem}>
            <dt>Assignment</dt>
            <dd>Test login, password reset, and account settings.</dd>
          </div>
          <div className={styles.assignmentItem}>
            <dt>Test account</dt>
            <dd>Provided for pages that require sign-in.</dd>
          </div>
          <div className={styles.assignmentItem}>
            <dt>Allowed for this run</dt>
            <dd>
              <ul className={styles.scopeList}>
                <li>GET, POST /login · Session</li>
                <li>GET, POST /account/* · Test</li>
              </ul>
            </dd>
          </div>
        </dl>

        <div className={styles.run}>
          <div className={styles.runBar}>
            <p className={styles.runStatus} aria-live="polite">
              <span className={styles.statusDot} data-phase={scene.phase} />
              {scene.status}
              <span className={styles.runMeta}>
                {scene.actions} of 100 actions · 20-minute limit
              </span>
            </p>
            <div className={styles.runActions}>
              {playing ? (
                <button
                  type="button"
                  className={styles.secondary}
                  onClick={() => setPlaying(false)}
                >
                  Stop
                </button>
              ) : null}
              {paused ? (
                <button
                  type="button"
                  className={styles.secondary}
                  onClick={() => setPlaying(true)}
                >
                  Continue
                </button>
              ) : null}
              {complete || (!playing && step === 0) ? (
                <button
                  type="button"
                  className={styles.secondary}
                  onClick={complete ? replay : watch}
                >
                  {complete ? "Replay" : "Watch this run"}
                </button>
              ) : null}
              {paused ? (
                <button
                  type="button"
                  className={styles.secondary}
                  onClick={replay}
                >
                  Replay
                </button>
              ) : null}
            </div>
          </div>

          <div className={styles.browser} aria-hidden="true">
            <div className={styles.urlBar}>
              <span className={styles.url}>{origin + scene.path}</span>
            </div>
            <DemoApp scene={scene} />
          </div>

          {activity.length ? (
            <ol className={styles.activity} aria-live="polite">
              {activity.slice(-4).map((line, index, list) => (
                <li
                  key={`${line}-${index}`}
                  data-current={index === list.length - 1 ? "true" : "false"}
                >
                  {line}
                </li>
              ))}
            </ol>
          ) : (
            <p className={styles.activityEmpty}>
              Start the run to see what the agent does.
            </p>
          )}
        </div>
      </section>

      <section
        className={styles.card}
        aria-labelledby="finding-title"
        id="finding"
      >
        <p className={styles.findingStatus}>
          <span
            className={styles.statusDot}
            data-phase={
              scene.finding === "confirmed"
                ? "confirmed"
                : scene.finding === "candidate"
                  ? "verifying"
                  : "ready"
            }
          />
          {scene.finding === "confirmed"
            ? "Confirmed"
            : scene.finding === "candidate"
              ? "Awaiting verification"
              : "No finding yet"}
        </p>
        <h2 id="finding-title">
          {scene.finding === "hidden"
            ? "Waiting for a confirmed finding"
            : "Password reset still accepts the previous password"}
        </h2>
        {scene.finding === "hidden" ? (
          <p className={styles.intro}>
            Findings appear after the recorded evidence passes verification. The
            explorer can propose a bug. A separate verifier has to reproduce it
            with a fresh identity before Lux confirms it.
          </p>
        ) : (
          <>
            <dl className={styles.facts}>
              <div>
                <dt>Surface</dt>
                <dd>POST /account/password</dd>
              </div>
              <div>
                <dt>Expected</dt>
                <dd>
                  After a successful password change, the previous password must
                  not sign the customer in.
                </dd>
              </div>
              <div>
                <dt>Actual</dt>
                <dd>
                  A new session authenticated with the previous password and
                  reached /account.
                </dd>
              </div>
              <div>
                <dt>Verification</dt>
                <dd>
                  {scene.finding === "confirmed"
                    ? "An independent verifier reproduced the same failure with a fresh identity."
                    : "A verifier is replaying the saved steps with a new session."}
                </dd>
              </div>
            </dl>
            {scene.finding === "confirmed" ? (
              <div className={styles.evidence}>
                <div className={styles.evidenceNav}>
                  <button
                    type="button"
                    aria-pressed={evidence === "screenshot"}
                    className={styles.evidenceTab}
                    onClick={() => setEvidence("screenshot")}
                  >
                    Screenshot
                  </button>
                  <button
                    type="button"
                    aria-pressed={evidence === "network"}
                    className={styles.evidenceTab}
                    onClick={() => setEvidence("network")}
                  >
                    Network
                  </button>
                </div>
                {evidence === "screenshot" ? (
                  <div className={styles.browser}>
                    <div className={styles.urlBar}>
                      <span className={styles.url}>{origin}/account</span>
                    </div>
                    <DemoApp
                      scene={{
                        screen: "welcome",
                        email: "customer@example.com",
                        passwordFilled: true,
                      }}
                    />
                  </div>
                ) : (
                  <ul className={styles.network}>
                    <li>
                      <span>POST /account/password</span>
                      <span>200</span>
                    </li>
                    <li>
                      <span>POST /login</span>
                      <span>200</span>
                    </li>
                    <li>
                      <span>GET /account</span>
                      <span>200</span>
                    </li>
                  </ul>
                )}
              </div>
            ) : null}
          </>
        )}
      </section>
    </>
  );
}

function DemoApp({
  scene,
}: {
  scene: Pick<Scene, "screen" | "email"> & { passwordFilled?: boolean };
}) {
  if (scene.screen === "password") {
    return (
      <div className={styles.app}>
        <p className={styles.appHeading}>Change password</p>
        <div className={styles.appField}>
          <span>Current password</span>
          <span className={styles.appValue}>••••••••</span>
        </div>
        <div className={styles.appField}>
          <span>New password</span>
          <span className={styles.appValue}>••••••••</span>
        </div>
        <span className={styles.appButton}>Save password</span>
      </div>
    );
  }
  if (scene.screen === "welcome") {
    return (
      <div className={styles.app}>
        <p className={styles.appHeading}>Account</p>
        <p className={styles.appBody}>
          You are signed in as {scene.email || "customer@example.com"}.
        </p>
        <p className={styles.appBody}>Password last changed just now.</p>
      </div>
    );
  }
  return (
    <div className={styles.app}>
      <p className={styles.appHeading}>Sign in</p>
      <div className={styles.appField}>
        <span>Email</span>
        <span className={scene.email ? styles.appValue : styles.appEmpty}>
          {scene.email || "Email"}
        </span>
      </div>
      <div className={styles.appField}>
        <span>Password</span>
        <span
          className={scene.passwordFilled ? styles.appValue : styles.appEmpty}
        >
          {scene.passwordFilled ? "••••••••" : "Password"}
        </span>
      </div>
      <span className={styles.appButton}>Continue</span>
    </div>
  );
}
