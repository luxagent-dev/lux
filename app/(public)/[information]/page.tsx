import { notFound } from "next/navigation";
import PublicLinks, { publicPages } from "../../public-links";
import styles from "../../public-information.module.css";
import { informationPages, SUPPORT_EMAIL } from "../../information";
import Pricing from "../../pricing";
import { shareMetadata } from "../../share-metadata";

export const dynamicParams = false;
// Model rates can change on a set date; rebuild the pages daily.
export const revalidate = 86400;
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
    <div className={styles.page}>
      <header className={styles.header}>
        <a className={styles.logo} href="/home" aria-label="Lux home">
          <img src="/logo.png" alt="" width={32} height={24} />
          Lux
        </a>
        <a href="/sign-up">Create an account</a>
      </header>
      <main className={styles.article}>
        <h1>{page.title}</h1>
        {page.intro && <p className={styles.intro}>{page.intro}</p>}
        {information === "support" && (
          <a className={styles.contact} href={`mailto:${SUPPORT_EMAIL}`}>
            {SUPPORT_EMAIL}
          </a>
        )}
        {information === "pricing" && <Pricing />}
        {page.sections.map(([title, ...blocks]) => (
          <section key={title}>
            <h2>{title}</h2>
            {blocks.map((block) =>
              typeof block === "string" ? (
                <p key={block}>{block}</p>
              ) : (
                <ul key={block.join()}>
                  {block.map((text) => (
                    <li key={text}>{text}</li>
                  ))}
                </ul>
              ),
            )}
          </section>
        ))}
      </main>
      <footer className={styles.footer}>
        <PublicLinks />
      </footer>
    </div>
  );
}
