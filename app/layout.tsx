import type { ReactNode } from "react";
import "../web/style.css";
import { elsewhereScript, keptPageScript } from "../web/kept-page.ts";
import { themeScript } from "../web/theme-script.ts";
import { siteOrigin } from "./site-origin";
export const metadata = {
  metadataBase: new URL(siteOrigin),
  title: "Lux",
  description:
    "Scoped software test agents that find and confirm bugs in web apps, HTTP APIs, MCP tools, and CLIs.",
  icons: {
    icon: { url: "/brand/lux-icon.png", type: "image/png", sizes: "96x96" },
    apple: { url: "/brand/lux-avatar.png", sizes: "512x512" },
  },
};
export default function Layout({ children }: { children: ReactNode }) {
  return (
    // themeScript sets data-mode from the system color scheme before hydration.
    // Public pages scroll smoothly to their parts, but not from page to page.
    <html lang="en" data-scroll-behavior="smooth" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
        <script dangerouslySetInnerHTML={{ __html: keptPageScript }} />
        <script dangerouslySetInnerHTML={{ __html: elsewhereScript }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
