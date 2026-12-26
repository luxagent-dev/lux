import type { ReactNode } from "react";
import "./landing.css";
import { NAME } from "./content/name.ts";
import { PhotoScene, type Photo } from "./photo-scene.tsx";
import { grain, southStack } from "./south-stack.ts";
import { typefaces } from "./typefaces.ts";
import { LogoMark } from "./ui.tsx";

/** The footer's lighthouse, with the lamp in the middle of a tall panel. */
const lighthouse: Photo = {
  ...southStack,
  wide: { width: 1.24, height: 2.05, at: [0.5, 0.46] },
};

/**
 * The page around sign-in, sign-up and the other account forms. The form
 * starts at the same height on all of them, so moving between two of them
 * does not move the heading.
 */
export function AccountPage({
  links,
  children,
}: {
  links: { label: string; href: string }[];
  children: ReactNode;
}) {
  return (
    <main className={`landing ${typefaces}`} data-mode="dark">
      <div className="min-h-svh lg:grid lg:grid-cols-2">
        <div className="flex min-h-svh min-w-0 flex-col px-5 py-6 sm:px-6 lg:p-8">
          <a
            href="/"
            aria-label="Lux home"
            className="inline-flex items-center gap-3 self-start rounded-[0.25rem]"
          >
            <LogoMark size={34} />
            <span
              aria-hidden="true"
              className="serif wordmark text-[1.5rem] leading-8 text-ink"
            >
              {NAME}
            </span>
          </a>
          {/* the lighthouse waits for this form */}
          <div
            data-scene-after
            className="mx-auto w-full max-w-[25rem] pb-12 pt-12 sm:pt-[max(3rem,13svh)]"
          >
            {children}
          </div>
          {links.length > 0 && (
            <nav
              aria-label="Lux information"
              className="mx-auto mt-auto flex w-full max-w-[25rem] flex-wrap gap-x-5"
            >
              {links.map(({ label, href }) => (
                <a
                  key={href}
                  href={href}
                  className="inline-flex h-10 items-center rounded-[0.25rem] font-ui text-[max(0.875rem,13px)] text-[#858585] transition-colors duration-200 hover:text-white lg:h-8"
                >
                  {label}
                </a>
              ))}
            </nav>
          )}
        </div>
        <div className="p-4 pl-0 max-lg:hidden">
          <div className="sticky top-4 isolate h-[calc(100svh-2rem)] overflow-hidden rounded-[1.25rem] border border-line-strong">
            <PhotoScene photo={lighthouse} grain={grain} />
          </div>
        </div>
      </div>
    </main>
  );
}
