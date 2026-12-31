import type { Metadata, Viewport } from "next";
import { NextProvider } from "fumadocs-core/framework/next";
import localFont from "next/font/local";
import type { ReactNode } from "react";
import logoDark from "./brand/lux-logo-white.png";
import logoLight from "./brand/lux-logo-black.png";
import { Frame } from "../components/shell.tsx";
import { themeScript } from "../components/theme.tsx";
import { DOCS } from "../lib/site.ts";
import "./docs.css";

// Copies of the homepage's fonts, see app/homepage/typefaces.ts.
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
        className={`${when} h-auto w-[1.625rem] shrink-0`}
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
      className={`${ui.variable} ${display.variable}`}
    >
      <body>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
        <NextProvider>
          <Frame logo={logo}>{children}</Frame>
        </NextProvider>
      </body>
    </html>
  );
}
