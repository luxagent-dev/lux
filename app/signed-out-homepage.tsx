import Homepage from "./homepage";
import WorkspaceSignIn from "./workspace-sign-in";

// What a signed-out visitor sees at "/". It has no per-request data, so the
// proxy serves it as a prerendered page instead of rendering "/" each time.
export default function SignedOutHomepage() {
  return (
    <>
      <WorkspaceSignIn />
      <Homepage />
    </>
  );
}
