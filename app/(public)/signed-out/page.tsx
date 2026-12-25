import Homepage from "../../homepage/homepage";
import WorkspaceSignIn from "../../workspace-sign-in";

export { homepageMetadata as metadata } from "../../homepage/homepage";

// Model prices can change on a set date; rebuild the page daily.
export const revalidate = 86400;

// Prerendered target of the proxy's rewrite for signed-out visits to "/". It
// has no per-request data. The proxy redirects direct visits to "/".
export default function SignedOutPage() {
  return (
    <>
      <WorkspaceSignIn />
      <Homepage />
    </>
  );
}
