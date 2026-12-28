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
const atStart = (text: string, word: string) =>
  new RegExp(`(^|[^\\p{L}\\p{N}])${escape(stem(word))}`, "iu").test(text);
const inside = (text: string, word: string) =>
  text.toLowerCase().includes(stem(word));

/** Points for one name. A word at the start counts more than one inside. */
function points(text: string, words: string[]) {
  let sum = 0;
  for (const word of words)
    sum += atStart(text, word)
      ? 10
      : word.length > 2 && inside(text, word)
        ? 4
        : 0;
  const whole = words.join(" ");
  const name = text.toLowerCase();
  if (name === whole) return sum + 20;
  return name.startsWith(whole) ? sum + 8 : sum;
}

/** The words around the first match, in one line. */
function snippet(text: string, words: string[]) {
  const low = text.toLowerCase();
  const at = Math.min(
    ...words.map((word) => low.indexOf(stem(word))).filter((n) => n >= 0),
  );
  if (at < 30) return text.slice(0, 160);
  const from = text.lastIndexOf(" ", at - 20) + 1;
  return `…${text.slice(from, from + 160)}`;
}

/** Titles first, then headings, then text. At most MOST results. */
export function find(pages: IndexedPage[], query: string): Result[] {
  const words = wordsOf(query);
  if (!words.length) return [];
  const whole: (Result & { score: number })[] = [];
  const parts: (Result & { score: number })[] = [];
  for (const page of pages) {
    const { url, title, group } = page;
    const also = page.also ?? "";
    const known = `${title} ${also} ${group} ${page.detail}`;
    const inTitle = Math.max(points(title, words), points(also, words) - 1);
    const names = words.every((word) =>
      word.length > 2 ? inside(known, word) : atStart(known, word),
    );
    if (names)
      whole.push({
        url,
        title,
        group,
        detail: page.detail,
        part: false,
        score: inTitle * 10 + points(page.detail, words),
      });
    for (const { id, title: heading, detail } of page.headings) {
      const own = points(heading, words) + (detail ? points(detail, words) : 0);
      const all = `${heading} ${detail ?? ""} ${title} ${group}`;
      if (own && words.every((word) => atStart(all, word)))
        parts.push({
          url: `${url}#${id}`,
          title: heading,
          detail: detail ?? `${title}, ${group}`,
          group: SECTIONS,
          part: true,
          score: own * 10 + points(title, words),
        });
      else {
        const text = page.text
          .filter((part) => part.id === id)
          .find((part) => words.every((word) => atStart(part.words, word)));
        if (text)
          parts.push({
            url: `${url}#${id}`,
            title: heading,
            detail: `${title}: ${snippet(text.words, words)}`,
            group: SECTIONS,
            part: true,
            score: 1 + points(title, words) / 100,
          });
      }
    }
    if (!names) {
      const intro = page.text.find(
        (part) => !part.id && words.every((word) => atStart(part.words, word)),
      );
      if (intro)
        whole.push({
          url,
          title,
          group,
          detail: snippet(intro.words, words),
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
