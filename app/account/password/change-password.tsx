import LocalAuthForm from "../../local-auth-form";
import { changeOwnPassword } from "../../local-session";
import { look } from "../../homepage/account-look.ts";

// Changing the password ends the person's other sessions.
export default function ChangePassword() {
  return (
    <LocalAuthForm
      title="Change password"
      action={changeOwnPassword}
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
      done={
        <div>
          <h1 className={look.title}>Password changed</h1>
          <p className={look.note}>You're signed out everywhere else.</p>
          <p className={look.note}>
            <a href="/">Back to Lux</a>
          </p>
        </div>
      }
    />
  );
}
