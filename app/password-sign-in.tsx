"use client";

import { useActionState } from "react";
import { Input } from "@cloudflare/kumo/components/input";
import "@cloudflare/kumo/styles/standalone";
import styles from "./auth-page.module.css";
import { signInWithPasswordForm } from "./password-session";

// The sign-in form for a self-hosted server with one owner.
export default function PasswordSignIn({
  redirectUrl,
}: {
  redirectUrl: string;
}) {
  const [result, signIn, pending] = useActionState(signInWithPasswordForm, {});
  return (
    <form className={styles.passwordCard} action={signIn}>
      <h1 className={styles.cardTitle}>Sign in to Lux</h1>
      <input type="hidden" name="redirect_url" value={redirectUrl} />
      <Input
        label="Password"
        name="password"
        type="password"
        autoComplete="current-password"
        required
        autoFocus
        aria-invalid={result.error ? true : undefined}
        aria-describedby={result.error ? "sign-in-error" : undefined}
      />
      {result.error ? (
        <p id="sign-in-error" className={styles.passwordError} role="alert">
          {result.error}
        </p>
      ) : null}
      {/* design-system: native button: matches the primary action of the hosted sign-in card on this page. */}
      <button
        className={styles.passwordSubmit}
        type="submit"
        disabled={pending}
      >
        {pending ? "Signing in…" : "Sign in"}
      </button>
    </form>
  );
}
