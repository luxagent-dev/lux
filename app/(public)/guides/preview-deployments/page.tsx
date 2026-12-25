import { pageMetadata, readPage, section, split } from "../../../content";
import { GuidePage } from "../../../homepage/reading/guide-page";
import { Prose } from "../../../homepage/reading/prose";
import { PushDemo } from "../../../homepage/reading/push-demo";

export const metadata = pageMetadata("guides/preview-deployments");

export default function PreviewDeploymentsPage() {
  const page = readPage("guides/preview-deployments");
  const [, examples] = split(section(page, "Example comments"), "### ");
  const [bug, fixed, clean] = examples.map(({ title, body }) => (
    <Prose
      key={title}
      className="[&>h3]:mt-0 [&>h3]:mb-3"
    >{`### ${title}\n\n${body}`}</Prose>
  ));
  const { commits, perPull } = page.data as {
    commits: string[];
    perPull: number;
  };
  const title = "See what a push does";
  return (
    <GuidePage
      path="guides/preview-deployments"
      page={page}
      demos={{
        [title]: (
          <>
            <Prose>{`## ${title}\n\n${section(page, title)}`}</Prose>
            <PushDemo
              commits={commits}
              limit={perPull}
              comments={{ bug, fixed, clean }}
            />
          </>
        ),
        // Shown inside the demo.
        "Example comments": null,
      }}
    />
  );
}
