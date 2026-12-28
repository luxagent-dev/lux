import { notFound } from "next/navigation";
import {
  informationPages,
  sectionMarkdown,
  SUPPORT_EMAIL,
} from "../../information";
import { publicPages } from "../../public-links";
import { LINK, Prose } from "../../homepage/reading/prose";
import { ReadingPage } from "../../homepage/reading/reading-page";
import { shareMetadata } from "../../share-metadata";

export const dynamicParams = false;
export function generateStaticParams() {
  return Object.keys(publicPages).map((information) => ({ information }));
}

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
      lead={
        information === "support" ? (
          <>
            <p>
              <a
                className={`${LINK} [overflow-wrap:anywhere]`}
                href={`mailto:${SUPPORT_EMAIL}`}
              >
                {SUPPORT_EMAIL}
              </a>
            </p>
            <p>
              Or read{" "}
              <a className={LINK} href="https://docs.luxagent.dev">
                the docs
              </a>
              .
            </p>
          </>
        ) : (
          page.updated
        )
      }
    >
      {page.sections.map((section) => (
        <Prose key={section[0]}>{sectionMarkdown(section)}</Prose>
      ))}
    </ReadingPage>
  );
}
