import { pageMetadata, readPage } from "../../../content";
import { GuidePage } from "../../../homepage/reading/guide-page";

export const metadata = pageMetadata("guides/keep-bugs-fixed");

export default function KeepBugsFixedPage() {
  return (
    <GuidePage
      path="guides/keep-bugs-fixed"
      page={readPage("guides/keep-bugs-fixed")}
      demos={{}}
    />
  );
}
