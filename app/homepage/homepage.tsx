import type { Metadata } from "next";
import type { ComponentType } from "react";
import { markdownAddress } from "../markdown-paths.ts";
import { sharePicture as picture } from "../share-metadata.ts";
import { siteOrigin } from "../site-origin.ts";
import { Bento } from "./bento.tsx";
import { Console } from "./console.tsx";
import { features, sections, site } from "./content/site.ts";
import type { SectionId } from "./content/types.ts";
import { Hero } from "./hero.tsx";
import { HowItWorks } from "./how-it-works.tsx";
import { Pricing } from "./pricing.tsx";
import { Replay } from "./replay.tsx";

// "/" and "/home" show the same page, so both point search engines at "/".
export const homepageMetadata: Metadata = {
  title: site.title,
  description: site.description,
  applicationName: site.brand,
  alternates: {
    canonical: "/",
    types: { "text/plain": "/llms.txt", "text/markdown": markdownAddress("/") },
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
// engines read the site name from the WebSite entry. Prices are on /pricing.
const home = `${siteOrigin}/`;
const maker = { "@id": `${home}#organization` };
const structuredData = JSON.stringify({
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "Organization",
      ...maker,
      name: site.brand,
      url: home,
      logo: `${siteOrigin}/brand/lux-avatar.png`,
      sameAs: ["https://github.com/luxagent-dev"],
    },
    {
      "@type": "WebSite",
      "@id": `${home}#website`,
      name: site.brand,
      alternateName: new URL(siteOrigin).host,
      url: home,
      publisher: maker,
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
      featureList: features.cells.map(({ title }) => title),
      publisher: maker,
    },
  ],
}).replaceAll("<", "\\u003c");

const SECTIONS: Record<SectionId, ComponentType> = {
  product: Console,
  "how-it-works": HowItWorks,
  replay: Replay,
  features: Bento,
  pricing: Pricing,
};

export default function Homepage() {
  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: structuredData }}
      />
      <main>
        <Hero />
        {sections.map(({ id }) => {
          const Part = SECTIONS[id];
          return <Part key={id} />;
        })}
      </main>
    </>
  );
}
