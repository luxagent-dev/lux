import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { CopyButton } from "../../components/copy.tsx";
import { TEXT, TOOL } from "../../components/look.ts";
import { mdx } from "../../components/mdx.tsx";
import { Contents } from "../../components/toc.tsx";
import { placeOf } from "../../lib/navigation.ts";
import { SITE, SOURCE } from "../../lib/site.ts";
import { markdownAddress, source } from "../../lib/source.ts";

type Props = { params: Promise<{ slug?: string[] }> };

export const dynamicParams = false;
export const generateStaticParams = () => source.generateParams();

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const page = source.getPage((await params).slug);
  if (!page) return {};
  const { title, description } = page.data;
  return {
    title: page.url === "/" ? { absolute: title } : title,
    description,
    alternates: {
      canonical: page.url,
      types: { "text/markdown": markdownAddress(page.url) },
    },
    openGraph: { title, description, url: page.url, siteName: "Lux docs" },
  };
}

export default async function Page({ params }: Props) {
  const page = source.getPage((await params).slug);
  if (!page) notFound();
  const { body: Body, toc } = await page.data.load();
  const { before, after } = placeOf(page.url);
  const markdown = markdownAddress(page.url);
  const tools = (
    <>
      <CopyButton
        from={markdown}
        label="Copy page as Markdown"
        className={TOOL}
      >
        Copy page
      </CopyButton>
      <a href={markdown} className={TOOL}>
        View as Markdown
      </a>
      <a href={`${SOURCE}/edit/dev/docs/content/${page.path}`} className={TOOL}>
        Edit on GitHub
      </a>
    </>
  );
  return (
    <main className="pb-20 pt-10 lg:grid lg:grid-cols-[minmax(0,42rem)] lg:justify-between lg:pt-14 xl:grid-cols-[minmax(0,42rem)_13rem] xl:gap-16">
      <div className="min-w-0">
        <article>
          <h1
            id="content"
            tabIndex={-1}
            className="scroll-mt-28 font-serif text-[2.375rem] leading-[1.06] text-ink outline-none sm:text-[3rem]"
          >
            {page.data.title}
          </h1>
          <p className="mt-4 text-[1.125rem] font-medium leading-[1.75rem] text-nav lg:text-[1.25rem] lg:leading-[1.875rem]">
            {page.data.description}
          </p>
          <div className={`mt-8 ${TEXT}`}>
            <Body components={mdx} />
          </div>
        </article>
        <div className="no-print mt-14 flex flex-wrap gap-x-6 border-t border-line pt-3 xl:hidden">
          {tools}
        </div>
        <nav
          aria-label="Previous and next page"
          className="no-print mt-14 flex justify-between gap-6 border-t border-line pt-6 text-[1.125rem] font-medium leading-6 max-xl:mt-3"
        >
          {[before, after].map((other, index) =>
            other ? (
              <Link
                key={other.href}
                href={other.href}
                className={`rounded-[0.25rem] py-1 text-ink ${index ? "ml-auto text-right" : ""}`}
              >
                <span className="block font-ui text-[max(0.8125rem,12px)] font-normal leading-5 text-sub">
                  {index ? "Next" : "Previous"}
                </span>
                {other.title}
              </Link>
            ) : null,
          )}
        </nav>
        <footer className="no-print mt-14 flex flex-wrap gap-x-6 font-ui text-[max(0.875rem,12px)] text-sub">
          {[
            ["Support", "/support"],
            ["Privacy", "/privacy"],
            ["Terms", "/terms"],
          ].map(([label, path]) => (
            <a
              key={path}
              href={SITE + path}
              className="flex min-h-11 items-center rounded-[0.25rem] hover:text-ink lg:min-h-8"
            >
              {label}
            </a>
          ))}
        </footer>
      </div>
      <aside className="no-print sticky top-16 hidden max-h-[calc(100dvh-4rem)] self-start overflow-y-auto pt-8 font-ui xl:-mt-6 xl:block">
        <Contents items={toc} />
        <div className="mt-5 border-t border-line pt-4">{tools}</div>
      </aside>
    </main>
  );
}
