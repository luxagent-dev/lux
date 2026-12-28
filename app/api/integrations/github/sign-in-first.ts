import { appOrigin } from "../../../../src/agent-oauth";
import { githubReturnDestination } from "../../../../src/github-deployments";
import { authUrl } from "../../../auth-redirect";

/** Where someone goes whose session ended while they were on GitHub: to sign
 * in, and then to the page they came from, which says to connect again. */
export function signInFirst(returnTo: string | undefined) {
  const page = githubReturnDestination(undefined, returnTo, "failed");
  return new URL(
    authUrl("/sign-in", page.pathname + page.search + page.hash),
    appOrigin(),
  );
}
