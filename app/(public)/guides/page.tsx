import { readGuides } from "../../content";
import { GuideList } from "../../homepage/reading/guide-list";
import { ReadingPage } from "../../homepage/reading/reading-page";
import { shareMetadata } from "../../share-metadata";

export const metadata = shareMetadata(
  "guides",
  "Guides",
  "How to find bugs with Lux from your coding agent, check pull requests and MCP servers, and keep a fixed bug from coming back.",
);

export default function Guides() {
  return (
    <ReadingPage path="guides" title="Guides">
      <GuideList guides={readGuides()} />
    </ReadingPage>
  );
}
