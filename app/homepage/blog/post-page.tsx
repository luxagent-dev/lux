import { topicPath, type Post } from "../../blog.ts";
import { slug, split } from "../../content.ts";
import { PublicLink } from "../action-link.tsx";
import { Prose } from "../reading/prose.tsx";
import { Container } from "../ui.tsx";
import { Byline, Dated, Dot } from "./byline.tsx";
import { Contents } from "./contents.tsx";
import { Replay, type Frame } from "./replay.tsx";

const HEADING = "serif scroll-mt-28 text-[26px] leading-[1.2] text-ink";
// The approved sizes of a post are in pixels, for its column of 645px.
const TEXT = "text-[16px] leading-[24px] text-[#c4c4c2]";
const NOTE = "text-[16px] font-medium leading-[24px]";
/** A link in gray text. */
const QUIET = "transition-colors hover:text-white";

// Each step is a line of text, then its picture. The picture's title says where
// the pointer goes next and what to look at, in percentages of the picture.
const STEP = /^\d+\. (.+)\n\n +!\[(.+)\]\((\S+)(?: "(.+)")?\)$/gm;
function frames(markdown: string): Frame[] {
  const steps = [...markdown.matchAll(STEP)];
  if (!steps.length) throw new Error("A replay is missing its steps.");
  return steps.map(([, text, alt, image, places = ""]) => {
    const place = (name: string) =>
      new RegExp(`${name} ([\\d. ]+)`)
        .exec(places)?.[1]!
        .trim()
        .split(" ")
        .map(Number);
    return {
      text: text!,
      alt: alt!,
      image: image!,
      pointer: place("pointer") as Frame["pointer"],
      mark: place("mark") as Frame["mark"],
    };
  });
}

/**
 * A section of a post. Its address comes from its heading. A bug is titled "App: What happens",
 * and older links have the app's name.
 */
const read = ({ title, body }: Post["sections"][number]) => {
  const [text, parts] = split(body, "### ");
  const part = (wanted: string) =>
    parts.find((item) => item.title === wanted)?.body;
  const bug = part("The bug");
  const fix = part("After the fix");
  if (!bug || !fix) return { id: slug(title), title, text };
  const [app, what] = title.split(": ") as [string, string];
  return {
    id: slug(what),
    oldId: slug(app),
    title: what,
    text,
    replay: { name: app, before: frames(bug), after: frames(fix) },
    // The words after the last step.
    end: fix.replaceAll(STEP, "").trim(),
  };
};

function Topic({ topic }: { topic: string }) {
  return (
    <PublicLink href={topicPath(topic)} className={QUIET}>
      {topic}
    </PublicLink>
  );
}

/** A post: one column for everything, in the order of its Markdown file. */
export function PostPage({ post }: { post: Post }) {
  const sections = post.sections.map(read);
  return (
    <main className="reading">
      <Container
        wide
        className="relative pb-20 pt-[max(104px,4rem)] lg:pb-[7.5rem] lg:pt-[112px]"
      >
        {/* It stays in view as far as the post goes, so it never meets the footer. */}
        <div className="pointer-events-none absolute bottom-[7.5rem] top-[112px] max-lg:hidden">
          <nav
            aria-label="Blog"
            className={`pointer-events-auto sticky top-[112px] text-[#858585] ${NOTE}`}
          >
            <PublicLink href="/blog" className={QUIET}>
              Blog
            </PublicLink>
            <span aria-hidden="true"> / </span>
            <Topic topic={post.topic} />
          </nav>
        </div>
        <article className="reading-column mx-auto max-w-[645px]">
          <header>
            <p className={`text-[#858585] ${NOTE}`}>
              <Dated post={post} />
              <span className="lg:hidden">
                <Dot />
                <Topic topic={post.topic} />
              </span>
            </p>
            <h1
              id="content"
              tabIndex={-1}
              className="serif mt-[6px] text-[32px] leading-[1.1] text-ink outline-none sm:text-[40px]"
            >
              {post.title}
            </h1>
            <Byline post={post} className="mt-[22px] text-[#a4a4a2]" />
          </header>
          {sections.length > 1 && (
            <Contents
              links={sections.map(({ id, title }) => ({ id, title }))}
            />
          )}
          <Prose
            className={`${TEXT} mt-[45px] [&>p:first-child]:mt-0 [&>p]:mt-[22px]`}
          >
            {post.intro}
          </Prose>
          {sections.map(({ id, oldId, title, text, replay, end }) => (
            <section key={id} aria-labelledby={id} className="mt-[45px]">
              {oldId && <span id={oldId} className="block scroll-mt-28" />}
              <div className="group relative">
                {/* It is larger than the sign and reaches the heading, so the pointer can go there. */}
                <PublicLink
                  href={`#${id}`}
                  aria-label="Link to this section"
                  aria-describedby={id}
                  className="serif absolute -left-[36px] -top-[6px] w-[36px] py-[6px] pl-[9px] text-[26px] leading-[1.2] text-[#858585] opacity-0 transition-[opacity,color] duration-150 hover:text-ink focus-visible:text-ink focus-visible:opacity-100 group-hover:opacity-100 max-lg:hidden [@media(hover:none)]:hidden"
                >
                  #
                </PublicLink>
                <h2 id={id} className={HEADING}>
                  {title}
                </h2>
              </div>
              <Prose
                className={`${TEXT} [&>p:first-child]:mt-[11px] [&>p]:mt-[22px]`}
              >
                {text}
              </Prose>
              {replay && (
                <div className="my-[22px]">
                  <Replay {...replay} />
                </div>
              )}
              {end && (
                <Prose
                  className={`${TEXT} [&>p:first-child]:mt-0 [&>p]:mt-[22px]`}
                >
                  {end}
                </Prose>
              )}
            </section>
          ))}
          <div className="mt-[45px] text-[14px] font-medium leading-[21px] text-[#858585]">
            <p>
              Filed under: <Topic topic={post.topic} />
            </p>
            <p className="mt-[4px]">Author: {post.author}</p>
          </div>
        </article>
      </Container>
    </main>
  );
}
