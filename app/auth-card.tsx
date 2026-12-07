"use client";

import type { ReactNode } from "react";
import {
  Pending,
  Placeholder,
  SLOW_AFTER_MS,
  useSlow,
} from "../web/loading.tsx";
import styles from "./auth-page.module.css";

// Holds Clerk's exact card size while Clerk's script loads, so the links
// below never move. Clerk owns the title and subtitle copy; keep them equal.
const copy = {
  "sign-in": {
    title: "Sign in to Lux",
    subtitle: "Welcome back! Please sign in to continue",
    switchText: "Don’t have an account?",
    switchLabel: "Sign up",
  },
  "sign-up": {
    title: "Create your account",
    subtitle: "Welcome! Please fill in the details to get started.",
    switchText: "Already have an account?",
    switchLabel: "Sign in",
  },
};

type Flow = keyof typeof copy;

function Card({
  flow,
  switchUrl,
  children,
}: {
  flow: Flow;
  switchUrl: string;
  children: ReactNode;
}) {
  const text = copy[flow];
  return (
    <div className={styles.card} data-flow={flow}>
      <div className={styles.cardBody}>
        <h1 className={styles.cardTitle}>{text.title}</h1>
        <p className={styles.cardSubtitle}>{text.subtitle}</p>
        {children}
      </div>
      <div className={styles.cardFooter}>
        <p>
          {text.switchText} <a href={switchUrl}>{text.switchLabel}</a>
        </p>
      </div>
    </div>
  );
}

function Field({ label }: { label: string }) {
  return (
    <>
      <p className={styles.fieldLabel}>{label}</p>
      <div className={styles.field}>
        <Placeholder width="46%" />
      </div>
    </>
  );
}

export function AuthCardPending({
  flow,
  switchUrl,
}: {
  flow: Flow;
  switchUrl: string;
}) {
  // Clerk can stall without failing. Past the wait, offer the same recovery.
  const slow = useSlow(true, SLOW_AFTER_MS + 2000);
  if (slow) return <AuthCardFailed flow={flow} switchUrl={switchUrl} />;
  return (
    <Card flow={flow} switchUrl={switchUrl}>
      <Pending
        label={flow === "sign-in" ? "Loading sign-in" : "Loading sign-up"}
      >
        <div className={styles.providerButton}>
          <span className={styles.providerMark} />
          <Placeholder width={128} />
        </div>
        <p className={styles.divider}>or</p>
        <Field label="Email address" />
        {flow === "sign-up" ? <Field label="Password" /> : null}
        <div className={styles.submit}>
          <Placeholder width={62} />
        </div>
      </Pending>
    </Card>
  );
}

export function AuthCardFailed({
  flow,
  switchUrl,
}: {
  flow: Flow;
  switchUrl: string;
}) {
  return (
    <Card flow={flow} switchUrl={switchUrl}>
      <div className={styles.failure} role="alert">
        <h2>{flow === "sign-in" ? "Sign-in" : "Sign-up"} didn’t load</h2>
        <p>Check your connection, then try again.</p>
        <div className={styles.failureActions}>
          {/* design-system: native button: matches Clerk's own buttons on this brand page. */}
          <button
            type="button"
            className={styles.primary}
            onClick={() => window.location.reload()}
          >
            Try again
          </button>
          <a className={styles.secondary} href="/support">
            Contact support
          </a>
        </div>
      </div>
    </Card>
  );
}
