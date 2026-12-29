import { PublicLink } from "../homepage/action-link";
import { LINK } from "../homepage/reading/prose";
import { ReadingPage } from "../homepage/reading/reading-page";

export const metadata = { title: "Page not found" };

export default function NotFound() {
  return (
    <ReadingPage
      path=""
      title="Page not found"
      lead={
        <>
          Go to{" "}
          <PublicLink href="/" className={LINK}>
            the homepage
          </PublicLink>{" "}
          or{" "}
          <PublicLink href="https://docs.luxagent.dev" className={LINK}>
            the docs
          </PublicLink>
          .
        </>
      }
    >
      {null}
    </ReadingPage>
  );
}
