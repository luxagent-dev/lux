import { LinkButton } from "./arc/button.tsx";

// Without a link, the person can't open the pull request or GitHub didn't
// confirm that it is the one Lux published.
export function ExpiredReview({ url }: { url?: string }) {
  return (
    <>
      <h3>Review evidence expired</h3>
      <p role="status">
        {url
          ? "Open the pull request on GitHub to see its current status."
          : "Lux can no longer show this review."}
      </p>
      {url ? (
        <LinkButton
          variant="primary"
          className="expired-review-link"
          href={url}
          target="_blank"
          rel="noreferrer"
        >
          View on GitHub
        </LinkButton>
      ) : null}
    </>
  );
}
