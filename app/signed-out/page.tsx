import Homepage from "../homepage/homepage";
import WorkspaceSignIn from "../workspace-sign-in";

export {
  homepageMetadata as metadata,
  homepageViewport as viewport,
} from "../homepage/homepage";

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
