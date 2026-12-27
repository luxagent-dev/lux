import { readPage } from "../../content";
import { guidePaths } from "../../content-pages";
import { GuideList } from "../../homepage/reading/guide-list";
import { ReadingPage } from "../../homepage/reading/reading-page";
import { shareMetadata } from "../../share-metadata";

export const metadata = shareMetadata(
  "guides",
  "Guides",
  "Learn how to test MCP servers and preview deployments with Lux and run tests from your coding agent.",
);

export default function Guides() {
  const guides = guidePaths.map((path) => {
    const { title, description, data } = readPage(path);
    return {
      href: `/${path}`,
      title,
      summary: typeof data.summary === "string" ? data.summary : description,
    };
  });
  return (
    <ReadingPage path="guides" title="Guides">
      <GuideList guides={guides} />
    </ReadingPage>
  );
}
