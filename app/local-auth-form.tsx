"use client";

import { useActionState, useId, type ReactNode } from "react";
import { Alert } from "../web/arc/alert.tsx";
import { Button } from "../web/arc/button.tsx";
import { FormField } from "../web/arc/form-field.tsx";
import { PasswordInput } from "../web/arc/password-input.tsx";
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
          <Alert
            tone="danger"
            id="local-auth-error"
            className={look.error}
            title={result.error}
          />
        ) : null}
      </div>
      {lead}
      {Object.entries(hidden).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      {fields.map((field, index) => {
        const { label, value, type, ...names } = field;
        const control = {
          ...names,
          id: `${id}-${field.name}`,
          className: look.input,
          required: true,
          readOnly: value !== undefined,
          defaultValue: value,
          autoFocus: index === firstEditable,
          "aria-invalid":
            result.error && value === undefined ? true : undefined,
          "aria-describedby": result.error ? "local-auth-error" : undefined,
        };
        return (
          <FormField
            key={field.name}
            id={control.id}
            label={label}
            className={look.field}
            labelClassName={look.label}
          >
            {type === "password" ? (
              <PasswordInput
                {...control}
                shellClassName={look.passwordShell}
                revealClassName={look.reveal}
              />
            ) : (
              // design-system: native input: the control inside the Arc form field.
              <input {...control} type={type} />
            )}
          </FormField>
        );
      })}
      <Button
        className={look.strong}
        variant="primary"
        type="submit"
        loading={pending}
      >
        {pending ? pendingLabel : submit}
      </Button>
      {footer ? <p className={look.footer}>{footer}</p> : null}
    </form>
  );
}
