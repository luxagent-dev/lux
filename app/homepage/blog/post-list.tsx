import type { Post } from "../../blog.ts";
import { PublicLink } from "../action-link.tsx";
import { Container, LogoMark } from "../ui.tsx";
import { Byline, Dated, Dot } from "./byline.tsx";

const COVER = "aspect-[1.91] w-full";

/**
 * The blog, or one topic of it: a card for each post, the newest first. One post fills one of three
 * places in a row. The title starts where a post has its date, or its title under a line of gray.
 */
export function PostList({ topic, posts }: { topic?: string; posts: Post[] }) {
  return (
    <main className="reading">
      <Container
        wide
        className="pb-20 pt-[max(104px,4rem)] lg:pb-[7.5rem] lg:pt-[112px]"
      >
        {topic && (
          <p className="mb-[6px] text-[16px] font-medium leading-[24px] text-[#858585]">
            <PublicLink
              href="/blog"
              className="transition-colors hover:text-white"
            >
              Blog
            </PublicLink>
          </p>
        )}
        <h1
          id="content"
          tabIndex={-1}
          className="serif text-[32px] leading-[1.1] text-ink outline-none sm:text-[40px]"
        >
          {topic ?? "Blog"}
        </h1>
        {/* Safari only announces a list without markers when it has this role. */}
        <ul
          role="list"
          className="mt-[30px] grid gap-[10px] md:grid-cols-2 lg:grid-cols-3"
        >
          {posts.map((post) => (
            <li
              key={post.slug}
              className="relative min-w-0 rounded-[4px] bg-[#111] transition-colors duration-200 hover:bg-[#171717]"
            >
              {post.cover ? (
                // React fetches a plain image as soon as any page prefetches
                // this one. It leaves an image inside a picture to the browser.
                <picture>
                  <img
                    src={post.cover}
                    alt={post.coverAlt}
                    className={`${COVER} rounded-t-[4px] object-cover`}
                  />
                </picture>
              ) : (
                <div
                  className={`${COVER} flex items-center justify-center opacity-60`}
                >
                  <LogoMark size={72} />
                </div>
              )}
              <div className="px-[18px] pb-[20px] pt-[16px]">
                <p className="text-[16px] font-medium leading-[24px] text-[#949494]">
                  <Dated post={post} />
                  <Dot />
                  {post.topic}
                </p>
                <h2 className="serif mt-[4px] text-[24px] leading-[1.2] text-ink">
                  {/* The link covers the card, and so does its focus outline. */}
                  <PublicLink
                    href={`/blog/${post.slug}`}
                    className="post-link after:absolute after:inset-0 after:rounded-[4px]"
                  >
                    {post.title}
                  </PublicLink>
                </h2>
                <p className="mt-[7px] text-[16px] leading-[24px] text-[#a4a4a2]">
                  {post.summary}
                </p>
                <Byline post={post} className="mt-[15px] text-[#949494]" />
              </div>
            </li>
          ))}
        </ul>
      </Container>
    </main>
  );
}
