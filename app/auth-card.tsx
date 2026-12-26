"use client";

import { SignIn, SignUp, useClerk } from "@clerk/nextjs";
import { useLayoutEffect, useState, type ReactNode } from "react";
import { Alert } from "./homepage/arc/alert.tsx";
import { Button } from "./homepage/arc/button.tsx";
import { Pending, SLOW_AFTER_MS, useSlow } from "../web/loading.tsx";
import type { authAppearance } from "./auth-page";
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
        {text.switchText} <a href={switchUrl}>{text.switchLabel}</a>
      </p>
      {/* Reserve the line Clerk adds below the account link. */}
      <div aria-hidden="true" className={look.clerkFooterSpace} />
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

export function AuthCard({
  flow,
  switchUrl,
  redirectUrl,
  appearance,
}: {
  flow: Flow;
  switchUrl: string;
  redirectUrl: string;
  appearance: typeof authAppearance;
}) {
  const { status } = useClerk();
  const [mounted, setMounted] = useState(false);
  // Even with a fallback, a ready Clerk inserts its form container. Match
  // the server until hydration finishes, then let Clerk own the handoff.
  useLayoutEffect(() => setMounted(true), []);
  if (mounted && status === "error")
    return <AuthCardFailed flow={flow} switchUrl={switchUrl} />;

  const fallback = (
    <AuthCardPending flow={flow} switchUrl={switchUrl} announce={mounted} />
  );
  // Keep the lighthouse waiting, but announce only the client fallback.
  if (!mounted) return <div aria-busy="true">{fallback}</div>;
  return flow === "sign-in" ? (
    <SignIn
      fallback={fallback}
      appearance={appearance}
      forceRedirectUrl={redirectUrl}
      signUpForceRedirectUrl={redirectUrl}
      signUpUrl={switchUrl}
    />
  ) : (
    <SignUp
      fallback={fallback}
      appearance={appearance}
      forceRedirectUrl={redirectUrl}
      signInUrl={switchUrl}
    />
  );
}

function AuthCardPending({
  flow,
  switchUrl,
  announce,
}: {
  flow: Flow;
  switchUrl: string;
  announce: boolean;
}) {
  // Clerk can stall without failing. Past the wait, offer the same recovery.
  const slow = useSlow(true, SLOW_AFTER_MS + 2000);
  if (slow) return <AuthCardFailed flow={flow} switchUrl={switchUrl} />;
  return (
    <Card flow={flow} switchUrl={switchUrl}>
      <Pending
        label={
          !announce
            ? undefined
            : flow === "sign-in"
              ? "Loading sign-in"
              : "Loading sign-up"
        }
      >
        <div className={look.quiet}>
          <span className={look.longBar} />
        </div>
        <p className={look.divider}>or</p>
        <Field label="Email address" />
        {flow === "sign-up" ? <Field label="Password" /> : null}
        <div className={look.quiet}>
          <span className={look.shortBar} />
        </div>
      </Pending>
    </Card>
  );
}

function AuthCardFailed({
  flow,
  switchUrl,
}: {
  flow: Flow;
  switchUrl: string;
}) {
  return (
    <Card flow={flow} switchUrl={switchUrl}>
      <Alert
        tone="danger"
        className={look.notice}
        titleClassName={look.noticeTitle}
        title={`${flow === "sign-in" ? "Sign-in" : "Sign-up"} didn’t load`}
      >
        Check your connection, then try again.
      </Alert>
      <Button className={look.strong} onClick={() => window.location.reload()}>
        Try again
      </Button>
    </Card>
  );
}
