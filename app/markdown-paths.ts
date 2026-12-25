import { contentPages } from "./content-pages.ts";

// Every public page has a Markdown version at its address plus ".md", and at
// its own address for a request that prefers Markdown. This says which route
// makes each one.
const generated = ["pricing", "privacy", "terms", "support"];
const routes = new Map([
  ["/", "/page-markdown/home"],
  ["/home", "/page-markdown/home"],
  ...generated.map((path) => [`/${path}`, `/page-markdown/${path}`] as const),
  ...Object.keys(contentPages).map(
    (path) => [`/${path}`, `/markdown/${path}`] as const,
  ),
]);

export const generatedPages = ["home", ...generated];
export const publicPaths = [...routes.keys()];
export const markdownRoute = (path: string) => routes.get(path);
/** The address of a page's Markdown version. The homepage's is /index.md. */
export const markdownAddress = (path: string) =>
  `${path === "/" ? "/index" : path}.md`;

// How much an Accept header wants a type: its quality, and where it is listed.
function wanted(accept: string, types: string[]) {
  const listed = accept.split(",").map((entry, index) => {
    const [type, ...parameters] = entry
      .trim()
      .toLowerCase()
      .split(/\s*;\s*/);
    const quality = parameters.find((item) => /^q\s*=/.test(item));
    const value = quality ? Number(quality.split("=")[1]) : 1;
    return { type, quality: Number.isNaN(value) ? 0 : value, index };
  });
  for (const type of types) {
    const found = listed.find((item) => item.type === type);
    if (found) return { ...found, exact: type === types[0] };
  }
  return undefined;
}

/**
 * Whether a request asks for Markdown before HTML. It must name text/markdown:
 * "anything" means the page. A tie goes to the type that is listed first.
 */
export function prefersMarkdown(accept: string | null) {
  if (!accept) return false;
  const markdown = wanted(accept, ["text/markdown"]);
  if (!markdown?.quality) return false;
  const html = wanted(accept, ["text/html", "text/*", "*/*"]);
  if (!html || markdown.quality !== html.quality)
    return markdown.quality > (html?.quality ?? 0);
  return !html.exact || markdown.index < html.index;
}
