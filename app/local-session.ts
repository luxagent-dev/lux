"use server";

import { cookies } from "next/headers";
import { redirect, unstable_rethrow } from "next/navigation";
import { FormFieldError, UserError } from "../src/user-error.ts";
import { identityKind } from "../src/identity.ts";
import type { LocalSession } from "../src/local-accounts.ts";
import { log } from "../src/operational-logs.ts";
import { authUrl, safeAuthRedirect } from "./auth-redirect.ts";
import { sessionCookie } from "./local-cookies.ts";
import { requireIdentity } from "./identity.ts";
import type { ServerPerson } from "../web/admin-people.tsx";

// Browser actions for a server that keeps its own accounts. Next checks that
// server actions come from this site, so these forms need no CSRF token.

export interface FormResult {
  error?: string;
  field?: string;
  done?: boolean;
  destination?: string;
  // What to put back in the form, by field name. A form empties when it is sent.
  kept?: Record<string, string>;
}

async function accounts() {
  if (identityKind() !== "local")
    throw new UserError("This server does not keep its own accounts.", 404);
  return import("../src/local-accounts.ts");
}

const field = (form: FormData, name: string) => {
  const value = form.get(name);
  return typeof value === "string" ? value : "";
};

async function keepSession(session: LocalSession) {
  const { SESSION_COOKIE } = await accounts();
  (await cookies()).set(SESSION_COOKIE, session.value, sessionCookie(session));
}

const TRY_AGAIN = "That didn't work. Try again in a minute.";

// Runs a form's work and turns a refusal into the form's error message.
async function attempt(
  work: () => Promise<void>,
  failure: string,
): Promise<FormResult> {
  try {
    await work();
    return { done: true };
  } catch (error) {
    // Next handles the redirect when a session ends during a submission.
    unstable_rethrow(error);
    if (error instanceof FormFieldError)
      return { error: error.message, field: error.field };
    if (error instanceof UserError) return { error: error.message };
    log.error(failure, error);
    return { error: TRY_AGAIN };
  }
}

// A plain form post needs an HTTP redirect. With scripts running, let the
// browser load the destination instead of Next changing the page in place.
function openDashboard(form: FormData, destination: string): FormResult {
  const path = safeAuthRedirect(destination);
  if (field(form, "navigation") === "document") return { destination: path };
  redirect(path);
}

export async function signInWithEmail(
  _previous: FormResult,
  form: FormData,
): Promise<FormResult> {
  const result = await attempt(async () => {
    const { signIn } = await accounts();
    await keepSession(
      await signIn(field(form, "email"), field(form, "password")),
    );
  }, "Sign-in failed.");
  if (result.error) return result;
  return openDashboard(form, field(form, "redirect_url"));
}

const sendCode = (destination: string) =>
  attempt(async () => {
    const { sendActivationCode, invitationInPath } = await accounts();
    const invitation = invitationInPath(destination);
    if (!invitation)
      throw new UserError("Open your invitation link to create an account.");
    await sendActivationCode(invitation.link, invitation.token);
  }, "Sending an account verification code failed.");

export async function sendInvitedAccountCode(
  _previous: FormResult,
  form: FormData,
): Promise<FormResult> {
  const destination = safeAuthRedirect(field(form, "redirect_url"));
  const result = await sendCode(destination);
  if (result.error) return result;
  redirect(`${authUrl("/sign-up", destination)}&verify=1`);
}

export async function sendAnotherInvitedAccountCode(
  _previous: FormResult,
  form: FormData,
): Promise<FormResult> {
  return sendCode(safeAuthRedirect(field(form, "redirect_url")));
}

// Creates the invited person's account, then returns to the invitation link,
// where they accept it signed in.
export async function createInvitedAccount(
  _previous: FormResult,
  form: FormData,
): Promise<FormResult> {
  const destination = safeAuthRedirect(field(form, "redirect_url"));
  const result = await attempt(async () => {
    const { createAccountFromInvitation, invitationInPath } = await accounts();
    const invitation = invitationInPath(destination);
    if (!invitation)
      throw new UserError("Open your invitation link to create an account.");
    await keepSession(
      await createAccountFromInvitation(
        invitation.link,
        invitation.token,
        field(form, "password"),
        field(form, "code"),
      ),
    );
  }, "Account creation failed.");
  if (result.error) return { ...result, kept: { code: field(form, "code") } };
  return openDashboard(form, destination);
}

export async function resetPasswordWithLink(
  _previous: FormResult,
  form: FormData,
): Promise<FormResult> {
  const result = await attempt(async () => {
    const { resetPassword } = await accounts();
    await keepSession(
      await resetPassword(field(form, "token"), field(form, "password")),
    );
  }, "Password reset failed.");
  if (result.error) return result;
  return openDashboard(form, "/");
}

export async function changeOwnPassword(
  _previous: FormResult,
  form: FormData,
): Promise<FormResult> {
  return attempt(async () => {
    const { personId } = await requireIdentity("/account/password");
    const { changePassword } = await accounts();
    await keepSession(
      await changePassword(
        personId,
        field(form, "current_password"),
        field(form, "password"),
      ),
    );
  }, "Password change failed.");
}

export async function signOutOfLocalSession(workspaceInvite?: string) {
  const { SESSION_COOKIE } = await accounts();
  (await cookies()).delete({ name: SESSION_COOKIE, path: "/" });
  if (typeof workspaceInvite === "string" && workspaceInvite) {
    const path = safeAuthRedirect(
      `/?${new URLSearchParams({ workspaceInvite })}`,
    );
    if (path !== "/") redirect(authUrl("/sign-in", path));
  }
  redirect("/sign-in");
}

// --- Server administration, for the owner -----------------------------------

async function requireServerOwner() {
  const local = await accounts();
  const { adminOwner } = await import("./admin/access.ts");
  const owner = await adminOwner();
  if (!owner || !local.isServerOwner(owner))
    throw new UserError("Only the server owner can manage people.", 403);
  return local;
}

export interface ResetLinkResult extends FormResult {
  url?: string;
}

export async function createResetLink(
  personId: string,
): Promise<ResetLinkResult> {
  let url: string | undefined;
  const result = await attempt(async () => {
    url = await (await requireServerOwner()).createPasswordReset(personId);
  }, "Reset link creation failed.");
  return { ...result, url };
}

// The current list, for a page that did not get an answer to a change.
export async function serverPeople(): Promise<
  FormResult & { people?: ServerPerson[] }
> {
  let people: ServerPerson[] | undefined;
  const result = await attempt(async () => {
    people = await (await requireServerOwner()).listPeople();
  }, "Reading the people failed.");
  return { ...result, people };
}

export async function removePersonFromServer(
  personId: string,
): Promise<FormResult> {
  // Someone who is already out leaves the list, even if a later step failed.
  let out = false;
  const result = await attempt(async () => {
    const local = await requireServerOwner();
    try {
      await local.removePerson(personId);
    } catch (error) {
      out = error instanceof local.UnfinishedRemovalError;
      throw error;
    }
  }, "Removing a person failed.");
  return { ...result, done: result.done || out };
}
