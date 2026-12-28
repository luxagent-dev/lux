import { readGuides } from "../../content";
import { GuideList } from "../../homepage/reading/guide-list";
import { ReadingPage } from "../../homepage/reading/reading-page";
import { shareMetadata } from "../../share-metadata";

export const metadata = shareMetadata(
  "guides",
  "Guides",
  "Learn how to test MCP servers and preview deployments with Lux and run tests from your coding agent.",
);

export default function Guides() {
  return (
    <ReadingPage path="guides" title="Guides">
      <GuideList guides={readGuides()} />
    </ReadingPage>
  );
}
