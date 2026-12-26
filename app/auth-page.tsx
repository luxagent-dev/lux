import { AccountHistory } from "./account-history";
import type { ComponentProps, ReactNode } from "react";
import type { SignIn } from "@clerk/nextjs";
import AuthProvider from "./auth-provider";
import { clerkLook, look } from "./homepage/account-look.ts";
import { AccountPage } from "./homepage/account-page.tsx";
import { publicPages } from "./public-links";
import { identityKind } from "../src/identity.ts";

// Clerk reads these for the parts clerkLook does not name.
export const authAppearance = {
  variables: {
    colorPrimary: "#f3efe6",
    colorPrimaryForeground: "#141414",
    colorForeground: "#f4f4f2",
    colorMutedForeground: "#a4a4a2",
    colorBackground: "#040404",
    colorInput: "#0f0f0f",
    colorInputForeground: "#f4f4f2",
    colorNeutral: "#ffffff",
    colorBorder: "#ffffff",
    colorRing: "#5fb4e3",
    colorDanger: "#f0565f",
    colorSuccess: "#4cb862",
    colorWarning: "#e08f35",
    fontFamily: "var(--font-inter), ui-sans-serif, system-ui, sans-serif",
    fontWeight: { normal: 400, medium: 500, semibold: 500, bold: 500 },
    borderRadius: "0.5rem",
  },
  captcha: { theme: "dark", size: "flexible" },
  elements: clerkLook,
} satisfies ComponentProps<typeof SignIn>["appearance"];

// Clerk's wording where it repeats the heading or a label, runs past the one
// line there is under a field, or is not in sentence case.
const codeSent = "Enter the code sent to";
const authCopy: ComponentProps<typeof AuthProvider>["localization"] = {
  signUp: {
    start: { subtitle: "" },
    emailCode: { subtitle: codeSent },
  },
  signIn: {
    start: { subtitle: "" },
    password: { subtitle: "" },
    emailCode: { subtitle: codeSent },
    forgotPassword: { subtitle: codeSent, subtitle_email: codeSent },
    forgotPasswordAlternativeMethods: {
      title: "Forgot password?",
      label__alternativeMethods: "or",
    },
    resetPassword: { formButtonPrimary: "Reset password" },
    alternativeMethods: { subtitle: "" },
  },
  formFieldInputPlaceholder__emailAddress: "",
  formFieldInputPlaceholder__password: "",
  formFieldInputPlaceholder__signUpPassword: "",
  // Each of these fits on one line of the narrowest phone.
  unstable__errors: {
    form_identifier_exists__email_address: "That email is already in use.",
    form_password_incorrect: "Incorrect password. Try again.",
    form_password_pwned: "Found in a breach. Choose another.",
    passwordComplexity: { sentencePrefix: "Use" },
    zxcvbn: { goodPassword: "Meets the requirements." },
  },
};

// Someone making an account needs the policies and a way to get help. The
// public pages keep the full list in public-links.tsx.
const informationLinks = (["privacy", "terms", "support"] as const).map(
  (path) => ({ label: publicPages[path], href: `/${path}` }),
);

export default function AuthPage({
  children,
  hostedFlow,
}: {
  children: ReactNode;
  hostedFlow?: "sign-in" | "sign-up";
}) {
  return (
    <AuthProvider localization={authCopy}>
      <AccountHistory />
      {/* The hosted service's pricing and policies do not apply to a self-hosted server. */}
      <AccountPage links={identityKind() === "local" ? [] : informationLinks}>
        {hostedFlow ? (
          <>
            <noscript>
              <h1 className={look.title}>
                {hostedFlow === "sign-in"
                  ? "Sign in to Lux"
                  : "Create your account"}
              </h1>
              <p className={look.note}>
                {hostedFlow === "sign-in"
                  ? "Turn on JavaScript to sign in."
                  : "Turn on JavaScript to sign up."}{" "}
                <a href="/support">Support</a>
              </p>
            </noscript>
            <div className={look.scripted}>{children}</div>
          </>
        ) : (
          children
        )}
      </AccountPage>
    </AuthProvider>
  );
}
