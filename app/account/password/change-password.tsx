"use client";

import LocalAuthForm from "../../local-auth-form";
import { changeOwnPassword, type FormResult } from "../../local-session";
import styles from "../../auth-page.module.css";
import { useState } from "react";

// Changing the password ends the person's other sessions.
export default function ChangePassword() {
  const [changed, setChanged] = useState(false);
  if (changed)
    return (
      <div className={styles.localCard}>
        <h1 className={styles.cardTitle}>Password changed</h1>
        <p className={styles.localFooter}>You're signed out everywhere else.</p>
        <p className={styles.localFooter}>
          <a href="/">Back to Lux</a>
        </p>
      </div>
    );
  return (
    <LocalAuthForm
      title="Change password"
      action={async (previous: FormResult, form: FormData) => {
        const result = await changeOwnPassword(previous, form);
        if (result.done) setChanged(true);
        return result;
      }}
      submit="Change password"
      pending="Changing…"
      fields={[
        {
          label: "Current password",
          name: "current_password",
          type: "password",
          autoComplete: "current-password",
        },
        {
          label: "New password",
          name: "password",
          type: "password",
          autoComplete: "new-password",
        },
      ]}
      footer={<a href="/">Back to Lux</a>}
    />
  );
}
