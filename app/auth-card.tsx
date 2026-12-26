"use client";

import { useClerk } from "@clerk/nextjs";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { Alert } from "./homepage/arc/alert.tsx";
import { Button } from "./homepage/arc/button.tsx";
import { Pending, SLOW_AFTER_MS, useSlow } from "../web/loading.tsx";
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
  children,
}: {
  flow: Flow;
  switchUrl: string;
  children: ReactNode;
}) {
  const { status } = useClerk();
  const [mounted, setMounted] = useState(false);
  const [drawn, setDrawn] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // Clerk's fallback hides the mounting form, so its password field
    // cannot take focus. Watch for the same first child Clerk waits for,
    // leaving the form visible and the server's card and link in place.
    const container = host.current!;
    const observer = new MutationObserver(() => {
      if (!container.querySelector("[data-clerk-component] > *")) return;
      observer.disconnect();
      // Remove the card before the browser paints both together.
      flushSync(() => setDrawn(true));
    });
    observer.observe(container, { childList: true, subtree: true });
    // Match the server even when Clerk is ready before hydration.
    setMounted(true);
    return () => observer.disconnect();
  }, []);
  const failed = mounted && status === "error";
  return (
    <>
      {/* Mount at the final position so autofocus cannot scroll past the card. */}
      <div ref={host}>
        {mounted && !failed && status !== "loading" && children}
      </div>
      {failed ? (
        <AuthCardFailed flow={flow} switchUrl={switchUrl} />
      ) : (
        !drawn && <AuthCardPending flow={flow} switchUrl={switchUrl} />
      )}
    </>
  );
}

function AuthCardPending({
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
