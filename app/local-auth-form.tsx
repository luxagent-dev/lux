"use client";

import { useActionState, type ReactNode } from "react";
import { Input } from "@cloudflare/kumo/components/input";
import "@cloudflare/kumo/styles/standalone";
import styles from "./auth-page.module.css";
import type { FormResult } from "./local-session";

export interface LocalAuthField {
  label: string;
  name: string;
  type: "email" | "password";
  autoComplete: string;
  // Shown and submitted but not editable, such as an invited address.
  value?: string;
}

// A sign-in, account or password form for a server that keeps its own
// accounts. Each form posts to one server action.
export default function LocalAuthForm({
  title,
  subtitle,
  action,
  submit,
  pending: pendingLabel,
  fields,
  hidden = {},
  lead,
  footer,
}: {
  title: string;
  subtitle?: string;
  action: (previous: FormResult, form: FormData) => Promise<FormResult>;
  submit: string;
  pending: string;
  fields: LocalAuthField[];
  hidden?: Record<string, string>;
  // Shown above the fields, such as another way to sign in.
  lead?: ReactNode;
  footer?: ReactNode;
}) {
  const [result, run, pending] = useActionState(action, {});
  const firstEditable = fields.findIndex((field) => field.value === undefined);
  return (
    <form className={styles.localCard} action={run}>
      <div>
        <h1 className={styles.cardTitle}>{title}</h1>
        {subtitle ? <p className={styles.cardSubtitle}>{subtitle}</p> : null}
      </div>
      {lead}
      {Object.entries(hidden).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      {fields.map((field, index) => (
        <Input
          key={field.name}
          label={field.label}
          name={field.name}
          type={field.type}
          autoComplete={field.autoComplete}
          required
          readOnly={field.value !== undefined}
          defaultValue={field.value}
          autoFocus={index === firstEditable}
          aria-invalid={result.error ? true : undefined}
          aria-describedby={result.error ? "local-auth-error" : undefined}
        />
      ))}
      {result.error ? (
        <p id="local-auth-error" className={styles.localError} role="alert">
          {result.error}
        </p>
      ) : null}
      {/* design-system: native button: matches the primary action of the hosted sign-in card on this page. */}
      <button className={styles.localSubmit} type="submit" disabled={pending}>
        {pending ? pendingLabel : submit}
      </button>
      {footer ? <p className={styles.localFooter}>{footer}</p> : null}
    </form>
  );
}
