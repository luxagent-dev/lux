import { AccountHistory } from "./account-history";
import type { ComponentProps, ReactNode } from "react";
import type { SignIn } from "@clerk/nextjs";
import AuthProvider from "./auth-provider";
import { clerkLook, look } from "./homepage/account-look.ts";
import { AccountPage } from "./homepage/account-page.tsx";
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

// The form shows before the page's scripts run, and Back or Forward can come then too. Next.js
// finds that out later, but not for an address of the dashboard's, and the form would stay.
const early = `{
  const page = location.pathname;
  onpopstate = (event) => {
    if (!event.state && location.pathname !== page) location.reload();
  };
}`;

export default function AuthPage({
  children,
  hostedFlow,
  signedIn,
  redirectUrl,
}: {
  children: ReactNode;
  hostedFlow?: "sign-in" | "sign-up";
  /** The page is only for someone who is signed in. */
  signedIn?: boolean;
  /** Where someone goes after signing in, once safeAuthRedirect has checked it. */
  redirectUrl?: string;
}) {
  const hosted = identityKind() !== "local";
  return (
    <AuthProvider localization={authCopy}>
      <script dangerouslySetInnerHTML={{ __html: early }} />
      <AccountHistory />
      {/* The hosted service's site and policies do not apply to a self-hosted server. */}
      <AccountPage
        hosted={hosted}
        signedIn={signedIn}
        redirectUrl={redirectUrl}
      >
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
