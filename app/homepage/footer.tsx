import { footer, site } from "./content/site.ts";
import { ActionLink } from "./action-link.tsx";
import { PhotoScene } from "./photo-scene.tsx";
import { grain, southStack } from "./south-stack.ts";
import { Container, LogoMark } from "./ui.tsx";

/** Links that lead to the homepage, or to signing in, say nothing to someone who is signed in. */
const forVisitors = ({ href }: { href: string }) =>
  href.startsWith("#") || href === "/" || href === "/sign-in";

/** The words sit over the dark upper part of the photograph, which opens up below them. */
export function Footer({
  homepage,
}: {
  /** Whether this server has a homepage to link to. */
  homepage: boolean;
}) {
  const columns = footer.columns
    .map(({ title, links }) => ({
      title,
      links: links.filter(
        ({ href }) => homepage || !(href.startsWith("#") || href === "/"),
      ),
    }))
    .filter(({ links }) => links.length);
  return (
    <footer className="relative isolate overflow-hidden bg-page lg:h-svh lg:min-h-[44rem]">
      <PhotoScene photo={southStack} grain={grain} />
      <Container className="pt-16 sm:pt-20 lg:pt-[6.25rem]">
        <div data-scene-text>
          <div className="grid gap-11 lg:grid-cols-[1fr_auto] lg:gap-16">
            <div>
              <ActionLink
                to={{ href: "#top" }}
                className="inline-flex items-center gap-3"
              >
                <LogoMark size={38} />
                <span className="serif wordmark -mt-1 text-[1.75rem] leading-7 text-[#e6e6e4]">
                  {site.brand}
                </span>
              </ActionLink>
              <p className="mt-[1.125rem] max-w-[19.375rem] text-[1.125rem] font-medium leading-[1.625rem] text-[#a6a6a4]">
                {footer.text}
              </p>
            </div>
            <div className="grid grid-cols-2 gap-x-6 gap-y-9 sm:grid-cols-[repeat(3,auto)] lg:gap-x-14 xl:grid-cols-[repeat(5,auto)]">
              {columns.map(({ title, links }) => (
                <nav
                  key={title}
                  aria-label={title}
                  // The guides have the longest names, so on a phone they get a row.
                  className={`${title === "Guides" ? "max-sm:col-span-2" : ""} ${links.every(forVisitors) ? "for-visitors" : ""}`}
                >
                  <h3 className="text-[1rem] font-medium leading-6 text-[#a0a09e]">
                    {title}
                  </h3>
                  <ul className="mt-1">
                    {links.map((l) => (
                      <li
                        key={l.label}
                        className={forVisitors(l) ? "for-visitors" : ""}
                      >
                        <ActionLink
                          to={l}
                          className="inline-block whitespace-nowrap text-[1.125rem] font-medium leading-10 text-[#dededc] transition-colors hover:text-white active:text-white/70 lg:leading-9"
                        >
                          {l.label}
                        </ActionLink>
                      </li>
                    ))}
                  </ul>
                </nav>
              ))}
            </div>
          </div>
          <div className="mt-10 border-t border-white/10 pt-5 text-[1rem] font-medium text-[#a6a6a4] lg:mt-9">
            <p>{footer.copyright}</p>
          </div>
        </div>
      </Container>
      {/* room for the picture under the links, on phones and tablets */}
      <div aria-hidden="true" className="h-[28rem] sm:h-[36rem] lg:hidden" />
    </footer>
  );
}
