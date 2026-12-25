import { pageMetadata, readPage } from "../../../content";
import { GuidePage } from "../../../guide-page";

export const metadata = pageMetadata("guides/beyond-code-review");

export default function BeyondCodeReviewPage() {
  return <GuidePage page={readPage("guides/beyond-code-review")} demos={{}} />;
}
