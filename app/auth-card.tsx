"use client";

import type { ReactNode } from "react";
import {
  Pending,
  Placeholder,
  SLOW_AFTER_MS,
  useSlow,
} from "../web/loading.tsx";
import { look } from "./homepage/account-look.ts";

// Holds the place of Clerk's form while its script loads, with the same parts
// at the same size, so nothing moves when it arrives. Clerk owns the copy;
// keep them equal.
const copy = {
  "sign-in": {
    title: "Sign in to Lux",
    switchText: "Don’t have an account?",
    switchLabel: "Sign up",
  },
  "sign-up": {
    title: "Create your account",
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
    <div>
      <h1 className={look.title}>{text.title}</h1>
      <div className={look.message} />
      {children}
      <p className={look.footer}>
        {text.switchText}{" "}
        <a href={switchUrl}>
          {text.switchLabel}
        </a>
      </p>
    </div>
  );
}

function Field({ label }: { label: string }) {
  return (
    <div className={look.field}>
      <p className={look.label}>{label}</p>
      <div className={look.input} />
    </div>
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
        className={look.pending}
      >
        <div className={look.quiet}>
          <Placeholder width={144} />
        </div>
        <p className={look.divider}>or</p>
        <Field label="Email address" />
        {flow === "sign-up" ? <Field label="Password" /> : null}
        <div className={look.quiet}>
          <Placeholder width={64} />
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
      <div role="alert">
        <h2 className={look.failed}>
          {flow === "sign-in" ? "Sign-in" : "Sign-up"} didn’t load
        </h2>
        <p className={look.failedText}>Check your connection, then try again.</p>
        <div className={look.actions}>
          {/* design-system: native button: the same button as Clerk's form, from the homepage's look. */}
          <button
            type="button"
            className={look.strong}
            onClick={() => window.location.reload()}
          >
            Try again
          </button>
          <a className={look.quiet} href="/support">
            Contact support
          </a>
        </div>
      </div>
    </Card>
  );
}
