"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { UserError } from "../src/domain.ts";
import { identityKind } from "../src/identity.ts";
import { log } from "../src/operational-logs.ts";
import { safeAuthRedirect } from "./auth-redirect.ts";

// Sign-in and sign-out for a password server. Next checks that server actions
// come from this site, so these forms need no separate CSRF token.

export interface SignInResult {
  error?: string;
}

function requirePasswordServer() {
  if (identityKind() !== "password")
    throw new UserError("This server does not use password sign-in.", 404);
}

const secure = () => (process.env.APP_ORIGIN || "").startsWith("https://");

export async function signInWithPasswordForm(
  _previous: SignInResult,
  form: FormData,
): Promise<SignInResult> {
  requirePasswordServer();
  const { SESSION_COOKIE, signInWithPassword } =
    await import("../src/password-identity.ts");
  const password = form.get("password");
  if (typeof password !== "string" || !password)
    return { error: "Enter the password." };
  try {
    const session = await signInWithPassword(password);
    (await cookies()).set(SESSION_COOKIE, session.value, {
      httpOnly: true,
      sameSite: "lax",
      secure: secure(),
      path: "/",
      maxAge: session.maxAge,
    });
  } catch (error) {
    if (error instanceof UserError) return { error: error.message };
    log.error("Password sign-in failed.", error);
    return { error: "Sign-in is unavailable. Try again in a minute." };
  }
  redirect(safeAuthRedirect(form.get("redirect_url")?.toString()));
}

export async function signOutOfPasswordSession() {
  requirePasswordServer();
  const { SESSION_COOKIE } = await import("../src/password-identity.ts");
  (await cookies()).delete({ name: SESSION_COOKIE, path: "/" });
  redirect("/sign-in");
}
