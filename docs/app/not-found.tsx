import { DocsLink } from "../components/link.tsx";
import { LINK } from "../components/look.ts";
import { Pane } from "../components/shell.tsx";

export default function NotFound() {
  return (
    <Pane>
      <div className="mx-auto max-w-[50rem] px-5 pb-16 pt-16 sm:px-8 lg:px-12">
        <h1
          id="content"
          tabIndex={-1}
          className="font-serif text-[2rem] leading-[1.1] text-ink outline-none sm:text-[2.5rem]"
        >
          There is no page here
        </h1>
        <p className="mt-3 text-[0.9375rem] leading-6">
          Search for it, or start from the{" "}
          <DocsLink href="/" className={LINK}>
            overview
          </DocsLink>
          .
        </p>
      </div>
    </Pane>
  );
}
