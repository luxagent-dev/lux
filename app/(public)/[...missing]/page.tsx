import { notFound } from "next/navigation";

// Every address that no other page or route has. Next.js can do this for the whole site with
// global-not-found.tsx, but that adds the fonts and styles of this page to every page of the app.
// Each one is rendered when asked for, so made-up addresses are never stored.
export const dynamic = "force-dynamic";

export const metadata = { title: "Page not found" };

export default function Page() {
  notFound();
}
