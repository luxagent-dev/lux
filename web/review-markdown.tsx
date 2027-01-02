import Markdown from "react-markdown";

// GitHub reads a relative link from its own page. Here it would open Lux.
function absolute(href: string, base?: string) {
  if (!base) return href;
  try {
    return new URL(href, base).href;
  } catch {
    return undefined;
  }
}

export function ReviewMarkdown({
  children,
  base,
}: {
  children: string;
  /** The GitHub page the text is from. */
  base?: string;
}) {
  return (
    <div className="review-markdown">
      <Markdown
        skipHtml
        disallowedElements={["img"]}
        components={{
          a: ({ children, href }) =>
            href && absolute(href, base) ? (
              <a href={absolute(href, base)} target="_blank" rel="noreferrer">
                {children}
              </a>
            ) : (
              <>{children}</>
            ),
        }}
      >
        {children}
      </Markdown>
    </div>
  );
}
