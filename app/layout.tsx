import type { ReactNode } from "react";
import "../web/style.css";
export const metadata = {
  title: "Lux · Agents",
  description: "Scoped software tests with verified findings.",
  icons: { icon: { url: "/logo.png", type: "image/png" }, apple: "/logo.png" },
};
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" data-mode="dark">
      <body>{children}</body>
    </html>
  );
}
