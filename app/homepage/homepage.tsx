import type { Metadata } from "next";
import type { ComponentType } from "react";
import { sharePicture as picture } from "../share-metadata.ts";
import { siteOrigin } from "../site-origin.ts";
import { maker, StructuredData } from "../structured-data.tsx";
import { Console } from "./console.tsx";
import { sections, site } from "./content/site.ts";
import type { SectionId } from "./content/types.ts";
import { Connect } from "./connect.tsx";
import { Faq } from "./faq.tsx";
import { Features } from "./features.tsx";
import { Fixes } from "./fixes.tsx";
import { Hero } from "./hero.tsx";
import { Pricing } from "./pricing.tsx";
import { WorksWith } from "./works-with.tsx";

// The server shows this page at "/", so that is the address for search engines.
export const homepageMetadata: Metadata = {
  title: site.title,
  description: site.description,
  applicationName: site.brand,
  alternates: {
    canonical: "/",
    types: { "text/plain": "/llms.txt", "text/markdown": "/home.md" },
  },
  openGraph: {
    type: "website",
    url: "/",
    siteName: site.brand,
    ...site.preview,
    images: [picture],
  },
  twitter: {
    card: "summary_large_image",
    ...site.preview,
    images: [picture],
  },
};

// Who makes Lux, what this site is called, and what the product is. Search
// engines read the site name from the WebSite entry. Prices are in /llms.txt and the dashboard.
const home = `${siteOrigin}/`;
const publisher = { "@id": maker["@id"] };
const structuredData = {
  "@context": "https://schema.org",
  "@graph": [
    {
      ...maker,
      sameAs: ["https://github.com/luxagent-dev"],
    },
    {
      "@type": "WebSite",
      "@id": `${home}#website`,
      name: site.brand,
      alternateName: new URL(siteOrigin).host,
      url: home,
      publisher,
    },
    {
      "@type": "SoftwareApplication",
      "@id": `${home}#software`,
      name: site.brand,
      url: home,
      description: site.description,
      applicationCategory: "DeveloperApplication",
      operatingSystem: "Web",
      image: `${siteOrigin}${picture.url}`,
      publisher,
    },
  ],
};

const SECTIONS: Record<SectionId, ComponentType> = {
  product: Console,
  features: Features,
  fixes: Fixes,
  connect: Connect,
  pricing: Pricing,
  faq: Faq,
};

export default function Homepage() {
  return (
    <>
      <StructuredData data={structuredData} />
      <main>
        <Hero />
        <WorksWith />
        {sections.map((id) => {
          const Part = SECTIONS[id];
          return <Part key={id} />;
        })}
      </main>
    </>
  );
}
