import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Icon } from "../../components/icons.tsx";
import { DocsLink } from "../../components/link.tsx";
import { mdx } from "../../components/mdx.tsx";
import { Rail } from "../../components/rail.tsx";
import { Pane } from "../../components/shell.tsx";
import { placeOf } from "../../lib/navigation.ts";
import { EDIT_BRANCH, SITE, SOURCE } from "../../lib/site.ts";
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

/** The words of a heading, which may have code in them. */
const wordsIn = (node: unknown): string =>
  Array.isArray(node)
    ? node.map(wordsIn).join("")
    : typeof node === "object" && node && "props" in node
      ? wordsIn((node.props as { children?: unknown }).children)
      : typeof node === "string" || typeof node === "number"
        ? String(node)
        : "";

export default async function Page({ params }: Props) {
  const page = source.getPage((await params).slug);
  if (!page) notFound();
  const { body: Body, toc } = await page.data.load();
  const { above, before, after } = placeOf(page.url);
  return (
    <>
      <Pane>
        <div className="mx-auto max-w-[50rem] px-5 pb-16 pt-8 sm:px-8 lg:px-12">
          <article>
            <nav aria-label="Breadcrumb">
              <ol className="-ml-1 flex flex-wrap items-center gap-1 text-[0.875rem]">
                {above.map(({ title, href }, at) => (
                  <li key={title} className="flex items-center gap-1">
                    {at > 0 && (
                      <Icon name="chevron" className="size-3.5 text-sub" />
                    )}
                    <DocsLink
                      href={href}
                      className="flex h-6 items-center rounded-[0.5rem] px-1 text-sub transition-colors duration-150 hover:text-ink max-lg:h-11"
                    >
                      {title}
                    </DocsLink>
                  </li>
                ))}
              </ol>
            </nav>
            <h1
              id="content"
              tabIndex={-1}
              className="mt-3 scroll-mt-24 font-serif text-[2rem] leading-[1.1] text-ink outline-none sm:text-[2.5rem]"
            >
              {page.data.title}
            </h1>
            <p className="mt-3 max-w-[38rem] text-[0.9375rem] leading-6 text-nav">
              {page.data.description}
            </p>
            <div className="mt-6 text-[0.9375rem] leading-[1.625rem]">
              <Body components={mdx} />
            </div>
          </article>
          <nav
            aria-label="Previous and next page"
            className="no-print mt-14 grid gap-3 border-t border-line pt-8 sm:grid-cols-2"
          >
            {[before, after].map((other, index) =>
              other ? (
                <DocsLink
                  key={other.href}
                  href={other.href}
                  className={`group flex min-h-19 flex-col justify-center gap-1 rounded-[0.875rem] border border-line px-4 py-3 transition-[border-color,background-color] duration-150 hover:border-edge hover:bg-hover ${index ? "items-end text-right sm:col-start-2" : ""}`}
                >
                  <span className="flex items-center gap-1.5 text-[0.8125rem] text-sub">
                    {!index && (
                      <Icon
                        name="back"
                        className="size-3.5 transition-[translate] duration-150 group-hover:-translate-x-0.5"
                      />
                    )}
                    {index ? "Next" : "Previous"}
                    {index > 0 && (
                      <Icon
                        name="arrow"
                        className="size-3.5 transition-[translate] duration-150 group-hover:translate-x-0.5"
                      />
                    )}
                  </span>
                  <span className="text-[0.9375rem] font-medium text-ink">
                    {other.title}
                  </span>
                </DocsLink>
              ) : null,
            )}
          </nav>
          <footer className="no-print mt-8 flex flex-wrap gap-x-5 text-[0.8125rem] text-sub">
            {[
              ["Support", "/support"],
              ["Privacy", "/privacy"],
              ["Terms", "/terms"],
            ].map(([label, path]) => (
              <a
                key={path}
                href={SITE + path}
                className="flex h-8 items-center rounded-[0.25rem] transition-colors duration-150 hover:text-ink max-lg:h-11"
              >
                {label}
              </a>
            ))}
          </footer>
        </div>
      </Pane>
      <Rail
        headings={toc.map(({ url, title, depth }) => ({
          id: url.slice(1),
          title: wordsIn(title),
          depth,
        }))}
        markdown={markdownAddress(page.url)}
        edit={`${SOURCE}/edit/${EDIT_BRANCH}/docs/content/${page.path}`}
      />
    </>
  );
}
