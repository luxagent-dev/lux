import type { ReactNode } from "react";
import "../web/style.css";
export const metadata = {
  title: "Lux · Bugs",
  description: "Scoped software tests with verified findings.",
  icons: { icon: { url: "/logo.png", type: "image/png" }, apple: "/logo.png" },
};
export default function Layout({ children }: { children: ReactNode }) {
  return (
    // theme.js sets data-mode from the system color scheme before hydration.
    <html lang="en" suppressHydrationWarning>
      <head>
        <script src="/theme.js" />
      </head>
      <body>{children}</body>
    </html>
  );
}
