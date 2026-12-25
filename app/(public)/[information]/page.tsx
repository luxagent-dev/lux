import { notFound } from "next/navigation";
import { informationPages, SUPPORT_EMAIL } from "../../information";
import { publicPages } from "../../public-links";
import { Pricing } from "../../homepage/reading/pricing-page";
import { LINK, Prose } from "../../homepage/reading/prose";
import { ReadingPage } from "../../homepage/reading/reading-page";
import { shareMetadata } from "../../share-metadata";

export const dynamicParams = false;
// Model rates can change on a set date; rebuild the pages daily.
export const revalidate = 86400;
export function generateStaticParams() {
  return Object.keys(publicPages).map((information) => ({ information }));
}

const GROUP = {
  label: "Lux information",
  quiet: true,
  links: Object.entries(publicPages).map(([path, label]) => ({
    label,
    href: `/${path}`,
  })),
};
type PageProps = { params: Promise<{ information: string }> };
function publicPage(information: string) {
  if (!Object.hasOwn(informationPages, information)) notFound();
  return informationPages[information]!;
}
export async function generateMetadata({ params }: PageProps) {
  const { information } = await params;
  const { title, description } = publicPage(information);
  return shareMetadata(information, title, description);
}
export default async function Page({ params }: PageProps) {
  const information = (await params).information;
  const page = publicPage(information);
  return (
    <ReadingPage
      path={information}
      title={page.title}
      // Pricing has its own cards and tables, which need the whole width.
      group={information === "pricing" ? undefined : GROUP}
    >
      {information === "support" && (
        <p className="mt-6 text-[1.125rem]">
          <a className={LINK} href={`mailto:${SUPPORT_EMAIL}`}>
            {SUPPORT_EMAIL}
          </a>
        </p>
      )}
      {information === "pricing" && <Pricing />}
      {page.sections.map(([title, ...blocks]) => (
        <Prose key={title}>
          {[
            `## ${title}`,
            ...blocks.map((block) =>
              typeof block === "string"
                ? block
                : block.map((text) => `- ${text}`).join("\n"),
            ),
          ].join("\n\n")}
        </Prose>
      ))}
    </ReadingPage>
  );
}
