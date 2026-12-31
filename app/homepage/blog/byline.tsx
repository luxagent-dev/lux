import { longDay, readingMinutes, type Post } from "../../blog.ts";

// A post and its card take these from the same fields, so they can't differ.

/** The font pulls a dot against the words around it. Without that it has a full space on both sides. */
export const Dot = () => (
  <span className="mx-[2px] whitespace-pre [font-kerning:none]"> · </span>
);

export const Dated = ({ post }: { post: Post }) => (
  <time dateTime={post.date}>{longDay(post.date)}</time>
);

export function Byline({ post, className }: { post: Post; className: string }) {
  return (
    <p
      className={`flex items-center gap-[8px] text-[16px] font-medium leading-[24px] ${className}`}
    >
      {post.authorPhoto && (
        <img
          src={post.authorPhoto}
          alt=""
          width={112}
          height={112}
          className="size-[24px] rounded-full"
        />
      )}
      <span>
        {post.author}
        <Dot />
        {readingMinutes(post)} min read
      </span>
    </p>
  );
}
