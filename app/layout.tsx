import type { ReactNode } from "react";
import "../web/style.css";
import { themeScript } from "../web/theme-script.ts";
import { siteOrigin } from "./site-origin";
export const metadata = {
  metadataBase: new URL(siteOrigin),
  title: "Lux · Bugs",
  description:
    "Scoped software test agents that find and confirm bugs in web apps, HTTP APIs, MCP tools, and CLIs.",
  icons: { icon: { url: "/logo.png", type: "image/png" }, apple: "/logo.png" },
};
export default function Layout({ children }: { children: ReactNode }) {
  return (
    // themeScript sets data-mode from the system color scheme before hydration.
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
