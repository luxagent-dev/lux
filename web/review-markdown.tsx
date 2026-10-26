import Markdown from "react-markdown";

export function ReviewMarkdown({ children }: { children: string }) {
  return (
    <div className="review-markdown">
      <Markdown
        skipHtml
        disallowedElements={["img"]}
        components={{
          a: ({ children, href }) =>
            href ? (
              <a href={href} target="_blank" rel="noreferrer">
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
