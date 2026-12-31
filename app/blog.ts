import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { Metadata } from "next";
import { readPage, slug as slugOf, type ContentPage } from "./content.ts";
import { shareMetadata, sharePicture } from "./share-metadata.ts";

// Each Markdown file in content/blog is a post, at /blog/ plus the file's name.
// Its header needs title, description, topic, author and date ("2026-12-24"). The posts of a
// topic are at /blog/topic/ plus its name. The address doesn't follow the title. It can also have
// - authorPhoto: a square picture of the author, such as /blog/authors/gavin-holtzapple.webp in public
// - summary: one or two sentences for its card on /blog, in place of the description
// - cover and coverAlt: the picture on the card, such as /bugs/cities/cover.webp in public,
//   and what it shows. Make it 1197 x 638 or larger in that shape. Without one the card has the logo.
// - share and shareAlt: the picture in link previews, a JPEG of 1200 x 630 such as
//   /blog/bugs-lux-found.jpg in public, and what it shows. Without one they have the picture of Lux.
// - updated: the day its text last changed, if that was after its date
export type Post = ContentPage & {
  slug: string;
  topic: string;
  /** The text on its card. */
  summary: string;
  /** The picture on its card, and what it shows. */
  cover?: string;
  coverAlt?: string;
  author: string;
  authorPhoto?: string;
  date: string;
  updated?: string;
  /** The picture in link previews. */
  share?: typeof sharePicture;
};

const DAY = /^\d{4}-\d\d-\d\d$/;

export function readPost(slug: string): Post {
  const page = readPage(`blog/${slug}`);
  const {
    topic,
    author,
    authorPhoto,
    date,
    summary = page.description,
    cover,
    coverAlt,
    share,
    shareAlt,
    updated,
  } = page.data;
  if (
    typeof topic !== "string" ||
    typeof author !== "string" ||
    typeof summary !== "string" ||
    typeof date !== "string" ||
    (authorPhoto !== undefined && typeof authorPhoto !== "string") ||
    !DAY.test(date) ||
    (updated !== undefined &&
      (typeof updated !== "string" || !DAY.test(updated) || updated < date))
  )
    throw new Error(
      `content/blog/${slug}.md needs a topic, an author and a date.`,
    );
  if (
    (share === undefined) !== (shareAlt === undefined) ||
    (share !== undefined && !String(share).endsWith(".jpg"))
  )
    throw new Error(
      `content/blog/${slug}.md needs both share, a JPEG, and shareAlt.`,
    );
  const post = {
    ...page,
    slug,
    topic,
    author,
    authorPhoto,
    date,
    summary,
    updated,
    share: share
      ? { ...sharePicture, url: String(share), alt: String(shareAlt) }
      : undefined,
  };
  if (cover === undefined && coverAlt === undefined) return post;
  if (typeof cover !== "string" || typeof coverAlt !== "string" || !coverAlt)
    throw new Error(`content/blog/${slug}.md needs both cover and coverAlt.`);
  return { ...post, cover, coverAlt };
}

/** Every post, the newest first. */
export const readPosts = () =>
  readdirSync(join(process.cwd(), "content/blog"))
    .filter((file) => file.endsWith(".md"))
    .sort()
    .map((file) => readPost(file.slice(0, -3)))
    .sort((a, b) => b.date.localeCompare(a.date));

/** The topics of the posts. The one of all posts would show the same list as /blog. */
export function readTopics(
  posts: readonly Pick<Post, "topic">[] = readPosts(),
) {
  return [...new Set(posts.map(({ topic }) => topic))].map((name) => ({
    name,
    slug: slugOf(name),
    ofAll: posts.every(({ topic }) => topic === name),
  }));
}
export const topicPath = (topic: string) => `/blog/topic/${slugOf(topic)}`;

/**
 * Minutes to read a post, for someone who reads 200 words a minute. Only its text counts, not the
 * steps of a replay or what its pictures show.
 */
export function readingMinutes({ intro, sections }: ContentPage) {
  const text = [intro, ...sections.flatMap(({ title, body }) => [title, body])]
    .join("\n")
    .replace(/^\d+\. .+\n\n +!\[.+$/gm, "")
    .replace(/^### .+$/gm, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\]\([^)]*\)/g, "");
  const words = text.match(/[\p{L}\p{N}][\p{L}\p{N}’'.,%-]*/gu) ?? [];
  return Math.ceil(words.length / 200);
}

// "2026-12-24" as "December 24, 2026", in the same words on every server.
export const longDay = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString("en-US", {
    dateStyle: "long",
    timeZone: "UTC",
  });

/** What the blog is about, for search engines, link previews and feed readers. */
export const about = "Real bugs Lux found, replayed step by step.";

/** What link previews and feed readers find on the list, or on a post. */
export function blogMetadata({
  post,
  topic,
}: {
  post?: Post;
  topic?: ReturnType<typeof readTopics>[number];
} = {}): Metadata {
  const shared = post
    ? shareMetadata(
        `blog/${post.slug}`,
        post.title,
        post.description,
        post.share,
      )
    : topic
      ? shareMetadata(`blog/topic/${topic.slug}`, topic.name, about)
      : shareMetadata("blog", "Blog", about);
  return {
    ...shared,
    alternates: {
      ...shared.alternates,
      types: {
        ...shared.alternates.types,
        "application/rss+xml": "/blog/rss.xml",
      },
    },
    ...(topic?.ofAll && { robots: { index: false } }),
    ...(post && {
      openGraph: {
        ...shared.openGraph,
        type: "article",
        publishedTime: post.date,
        modifiedTime: post.updated ?? post.date,
        authors: post.author,
      },
    }),
  };
}
