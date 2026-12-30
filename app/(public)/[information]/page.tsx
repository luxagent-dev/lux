import { notFound } from "next/navigation";
import { informationPages, SUPPORT_EMAIL } from "../../information";
import { publicPages } from "../../public-links";
import { LINK } from "../../homepage/reading/prose";
import { LegalPage, ReadingPage } from "../../homepage/reading/reading-page";
import { shareMetadata } from "../../share-metadata";

export const dynamicParams = false;
export function generateStaticParams() {
  return Object.keys(publicPages).map((information) => ({ information }));
}

type PageProps = { params: Promise<{ information: string }> };
// Privacy and Terms supply their own theme color from the reader's preference.
export async function generateViewport({ params }: PageProps) {
  return (await params).information === "support" ? {} : { themeColor: null };
}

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
  if (information !== "support")
    return <LegalPage key={information} path={information} page={page} />;
  return (
    <ReadingPage
      path={information}
      title={page.title}
      lead={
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
      }
    />
  );
}
