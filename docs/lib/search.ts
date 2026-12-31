/** What /search.json has for each page. */
export type IndexedPage = {
  url: string;
  title: string;
  /** Another name of the page, such as the title above its text. */
  also?: string;
  detail: string;
  group: string;
  headings: { id: string; title: string; detail?: string }[];
  /** The text below each heading. An empty id is the text above the first. */
  text: { id: string; words: string }[];
};
export type Result = {
  url: string;
  title: string;
  detail: string;
  group: string;
  part: boolean;
};

export const SECTIONS = "Sections";
export const MOST = 8;

/** Words that say nothing about the page, unless there are no others. */
const SMALL = new Set(
  "a an and are can do does for how i in is it much my of on or the to what with".split(
    " ",
  ),
);
export function wordsOf(query: string) {
  const words = query
    .toLowerCase()
    .split(/[\s?!,]+/)
    .filter(Boolean);
  const telling = words.filter((word) => !SMALL.has(word));
  return telling.length ? telling : words;
}

const escape = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The part of a word that its singular and its plural share. */
const stem = (word: string) =>
  word.length > 4 ? word.replace(/(?:ies|y|(?<=[^s])s)$/, "") : word;

function prepare(query: string) {
  const words = wordsOf(query);
  const terms = words.map((word) => {
    const root = stem(word);
    return {
      root,
      short: word.length <= 2,
      start: new RegExp(`(^|[^\\p{L}\\p{N}])${escape(root)}`, "iu"),
    };
  });
  return { phrase: words.join(" "), terms };
}
type Query = ReturnType<typeof prepare>;

/** Points for one name. A word at the start counts more than one inside. */
function points(text: string, { phrase, terms }: Query) {
  const name = text.toLowerCase();
  let sum = 0;
  for (const { start, short, root } of terms)
    sum += start.test(text) ? 10 : !short && name.includes(root) ? 4 : 0;
  if (name === phrase) return sum + 20;
  return name.startsWith(phrase) ? sum + 8 : sum;
}

/** The words around the first match, in one line. */
function snippet(text: string, { terms }: Query) {
  const low = text.toLowerCase();
  const at = Math.min(
    ...terms.map(({ root }) => low.indexOf(root)).filter((n) => n >= 0),
  );
  if (at < 30) return text.slice(0, 160);
  const from = text.lastIndexOf(" ", at - 20) + 1;
  return `…${text.slice(from, from + 160)}`;
}

/** Titles first, then headings, then text. At most MOST results. */
export function find(pages: IndexedPage[], input: string): Result[] {
  const query = prepare(input);
  if (!query.terms.length) return [];
  const matches = (text: string) =>
    query.terms.every(({ start }) => start.test(text));
  const whole: (Result & { score: number })[] = [];
  const parts: (Result & { score: number })[] = [];
  for (const page of pages) {
    const { url, title, group } = page;
    const also = page.also ?? "";
    const known = `${title} ${also} ${group} ${page.detail}`;
    const titleScore = points(title, query);
    const lower = known.toLowerCase();
    const names = query.terms.every(({ short, start, root }) =>
      short ? start.test(known) : lower.includes(root),
    );
    if (names) {
      const inTitle = Math.max(titleScore, points(also, query) - 1);
      whole.push({
        url,
        title,
        group,
        detail: page.detail,
        part: false,
        score: inTitle * 10 + points(page.detail, query),
      });
    }
    for (const { id, title: heading, detail } of page.headings) {
      const own = points(heading, query) + (detail ? points(detail, query) : 0);
      const all = `${heading} ${detail ?? ""} ${title} ${group}`;
      if (own && matches(all))
        parts.push({
          url: `${url}#${id}`,
          title: heading,
          detail: detail ?? `${title}, ${group}`,
          group: SECTIONS,
          part: true,
          score: own * 10 + titleScore,
        });
      else {
        const text = page.text.find(
          (part) => part.id === id && matches(part.words),
        );
        if (text)
          parts.push({
            url: `${url}#${id}`,
            title: heading,
            detail: `${title}: ${snippet(text.words, query)}`,
            group: SECTIONS,
            part: true,
            score: 1 + titleScore / 100,
          });
      }
    }
    if (!names) {
      const intro = page.text.find((part) => !part.id && matches(part.words));
      if (intro)
        whole.push({
          url,
          title,
          group,
          detail: snippet(intro.words, query),
          part: false,
          score: 1,
        });
    }
  }
  const best = (list: (Result & { score: number })[]) =>
    list.toSorted((a, b) => b.score - a.score);
  const sections = best(parts);
  const top = best(whole).slice(0, Math.max(5, MOST - sections.length));
  // A group stands where its best page is, and its pages stay together.
  const groups = [...new Set(top.map(({ group }) => group))];
  return [
    ...groups.flatMap((group) => top.filter((item) => item.group === group)),
    ...sections.slice(0, MOST - top.length),
  ].map(({ url, title, detail, group, part }) => ({
    url,
    title,
    detail,
    group,
    part,
  }));
}

/** A text cut where the words of the search are. */
export function marks(text: string, query: string) {
  const words = wordsOf(query).map((word) => escape(stem(word)));
  if (!words.length) return [{ text, hit: false }];
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}])(${words.sort((a, b) => b.length - a.length).join("|")})`,
    "giu",
  );
  const cut = text.split(pattern);
  return cut
    .map((piece, index) => ({ text: piece, hit: index % 2 === 1 }))
    .filter((piece) => piece.text);
}
