import { pageMetadata, readPage } from "../../../content";
import { GuidePage } from "../../../homepage/reading/guide-page";

export const metadata = pageMetadata("guides/beyond-code-review");

export default function BeyondCodeReviewPage() {
  return (
    <GuidePage
      path="guides/beyond-code-review"
      page={readPage("guides/beyond-code-review")}
      demos={{}}
    />
  );
}
