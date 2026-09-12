import type { ReactNode } from "react";
export const metadata = {
  title: "Lux · Agents",
  description: "Scoped software tests with verified findings.",
};
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <link rel="stylesheet" href="/style.css" />
      </head>
      <body>{children}</body>
    </html>
  );
}
