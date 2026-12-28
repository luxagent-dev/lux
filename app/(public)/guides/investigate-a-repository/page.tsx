import { pageMetadata, readPage } from "../../../content";
import { GuidePage } from "../../../homepage/reading/guide-page";

export const metadata = pageMetadata("guides/investigate-a-repository");

export default function InvestigateARepositoryPage() {
  return (
    <GuidePage
      path="guides/investigate-a-repository"
      page={readPage("guides/investigate-a-repository")}
      demos={{}}
    />
  );
}
