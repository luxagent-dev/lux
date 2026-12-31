"use client";

import {
  useActionState,
  useEffect,
  useId,
  useState,
  useSyncExternalStore,
  useTransition,
  type FormEvent,
  type ReactNode,
} from "react";
import { authUrl, localAuthRedirect } from "./auth-redirect.ts";
import { Alert } from "./homepage/arc/alert.tsx";
import { Button } from "./homepage/arc/button.tsx";
import { FormField } from "./homepage/arc/form-field.tsx";
import { PasswordInput } from "./homepage/arc/password-input.tsx";
import { look } from "./homepage/account-look.ts";
import type { FormResult } from "./local-session";

function watchHash(update: () => void) {
  window.addEventListener("hashchange", update);
  return () => window.removeEventListener("hashchange", update);
}

export function LocalAuthLink({
  redirectUrl,
  owner,
  className,
  children,
}: {
  redirectUrl: string;
  owner?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const hash = useSyncExternalStore(
    watchHash,
    () => window.location.hash,
    () => "",
  );
  const path = localAuthRedirect(redirectUrl, hash);
  const href = owner
    ? authUrl("/sign-in", path) + "&password=owner"
    : authUrl("/sso/start", path);
  return (
    <a className={className} href={href}>
      {children}
    </a>
  );
}

export interface LocalAuthField {
  label: string;
  name: string;
  type: "email" | "password" | "text";
  autoComplete: string;
  // Shown and submitted but not editable, such as an invited address.
  value?: string;
}

// A sign-in, account or password form for a server that keeps its own
// accounts. Each form posts to one server action. Pass that action itself, not
// a function around it, so the form also works before its scripts load.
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
  done,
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
  // Replaces the form once it succeeds, for an action that does not redirect.
  done?: ReactNode;
}) {
  const [posted, run, posting] = useActionState(action, {});
  const [submitted, setSubmitted] = useState<FormResult>();
  const [sending, start] = useTransition();
  const result = submitted ?? posted;
  const pending = posting || sending || !!result.destination;

  // A page restored from the back-forward cache can still show a pending
  // submission. Read the current session and form state from the server.
  useEffect(() => {
    function restore(event: PageTransitionEvent) {
      if (event.persisted) window.location.reload();
    }
    window.addEventListener("pageshow", restore);
    return () => window.removeEventListener("pageshow", restore);
  }, []);

  function submitForm(event: FormEvent<HTMLFormElement>) {
    if (done) return;
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    data.set("navigation", "document");
    start(async () => {
      const next = await action(result, data);
      setSubmitted(next);
      // The fragment never leaves the browser here, so it keeps its search
      // words. Leave explicit return addresses alone.
      if (next.destination)
        window.location.assign(
          next.destination === "/" && hidden.redirect_url === "/"
            ? "/" + window.location.hash
            : next.destination,
        );
    });
  }

  const id = useId();
  useEffect(() => {
    if (result.field) document.getElementById(`${id}-${result.field}`)?.focus();
  }, [id, result]);
  if (result.done && done) return done;
  const firstEditable = fields.findIndex((field) => field.value === undefined);
  return (
    <form action={run} onSubmit={submitForm}>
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
        const invalid =
          result.error &&
          (result.field ? result.field === field.name : value === undefined);
        const control = {
          ...names,
          id: `${id}-${field.name}`,
          className: look.input,
          required: true,
          readOnly: value !== undefined,
          defaultValue: value ?? result.kept?.[field.name],
          autoFocus: result.field
            ? result.field === field.name
            : index === firstEditable,
          "aria-invalid": invalid ? true : undefined,
          "aria-describedby": invalid ? "local-auth-error" : undefined,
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
      <Button className={look.strong} type="submit" loading={pending}>
        {pending ? pendingLabel : submit}
      </Button>
      {footer ? <p className={look.footer}>{footer}</p> : null}
    </form>
  );
}
