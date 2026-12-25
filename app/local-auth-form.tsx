"use client";

import { useActionState, useId, type ReactNode } from "react";
import { look } from "./homepage/account-look.ts";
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
  const id = useId();
  const firstEditable = fields.findIndex((field) => field.value === undefined);
  return (
    <form action={run}>
      <h1 className={look.title}>{title}</h1>
      {subtitle ? <p className={look.subtitle}>{subtitle}</p> : null}
      <div className={look.message}>
        {result.error ? (
          <p id="local-auth-error" className={look.error} role="alert">
            {result.error}
          </p>
        ) : null}
      </div>
      {lead}
      {Object.entries(hidden).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      {fields.map((field, index) => (
        <div key={field.name} className={look.field}>
          <label className={look.label} htmlFor={`${id}-${field.name}`}>
            {field.label}
          </label>
          {/* design-system: native input: the same field as Clerk's form, from the homepage's look. */}
          <input
            id={`${id}-${field.name}`}
            className={look.input}
            name={field.name}
            type={field.type}
            autoComplete={field.autoComplete}
            required
            readOnly={field.value !== undefined}
            defaultValue={field.value}
            autoFocus={index === firstEditable}
            aria-invalid={
              result.error && field.value === undefined ? true : undefined
            }
            aria-describedby={result.error ? "local-auth-error" : undefined}
          />
        </div>
      ))}
      {/* design-system: native button: the same button as Clerk's form, from the homepage's look. */}
      <button className={look.strong} type="submit" disabled={pending}>
        {pending ? pendingLabel : submit}
      </button>
      {footer ? <p className={look.footer}>{footer}</p> : null}
    </form>
  );
}
