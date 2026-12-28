import type { Metadata, Viewport } from "next";
import { NextProvider } from "fumadocs-core/framework/next";
import localFont from "next/font/local";
import type { ReactNode } from "react";
import logoDark from "./brand/lux-logo-white.png";
import logoLight from "./brand/lux-logo-black.png";
import { Bar } from "../components/bar.tsx";
import { Search, SearchButton } from "../components/search.tsx";
import { PageList } from "../components/sidebar.tsx";
import { ThemeChoice, themeScript } from "../components/theme.tsx";
import { navigation } from "../lib/navigation.ts";
import { DOCS } from "../lib/site.ts";
import "./docs.css";

// Copies of the homepage's fonts, see app/homepage/typefaces.ts.
const sans = localFont({
  src: "./fonts/InstrumentSans.woff2",
  variable: "--font-instrument-sans",
  adjustFontFallback: false,
  fallback: ["sans Fallback"],
  weight: "400 700",
});
const ui = localFont({
  src: "./fonts/Inter.woff2",
  variable: "--font-inter",
  adjustFontFallback: false,
  fallback: ["ui Fallback"],
  weight: "100 900",
});
const display = localFont({
  src: "./fonts/LuxDisplay.woff2",
  variable: "--font-lux-display",
  adjustFontFallback: false,
  fallback: ["display Fallback"],
  weight: "400",
});

export const metadata: Metadata = {
  metadataBase: new URL(DOCS),
  title: { default: "Lux documentation", template: "%s | Lux docs" },
};
export const viewport: Viewport = { colorScheme: "dark light" };

const logo = (
  <>
    {[
      { image: logoDark, when: "dark-only" },
      { image: logoLight, when: "light-only" },
    ].map(({ image, when }) => (
      <img
        key={when}
        src={image.src}
        alt=""
        width={image.width}
        height={image.height}
        className={`${when} h-auto w-[1.75rem]`}
      />
    ))}
  </>
);

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html
      lang="en"
      data-mode="dark"
      suppressHydrationWarning
      className={`${sans.variable} ${ui.variable} ${display.variable}`}
    >
      <body>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
        <NextProvider>
          <Bar
            logo={logo}
            menu={
              <>
                <PageList groups={navigation} />
                <div className="mt-7 px-2.5">
                  <ThemeChoice />
                </div>
              </>
            }
          />
          <div
            id="page"
            className="mx-auto max-w-[90rem] px-5 pt-16 sm:px-6 lg:grid lg:grid-cols-[14.5rem_minmax(0,1fr)] lg:gap-12 xl:gap-20"
          >
            <aside className="no-print sticky top-16 hidden h-[calc(100dvh-4rem)] flex-col self-start lg:flex">
              <div className="pb-5 pt-8">
                <SearchButton />
              </div>
              <div
                data-scrolls
                className="-mx-2.5 min-h-0 flex-1 overflow-y-auto overscroll-contain px-2.5 pb-6 [scrollbar-width:thin]"
              >
                <div className="-mx-2.5">
                  <PageList groups={navigation} />
                </div>
              </div>
              <div className="border-t border-line py-4">
                <ThemeChoice />
              </div>
            </aside>
            {children}
          </div>
          <Search />
        </NextProvider>
      </body>
    </html>
  );
}
