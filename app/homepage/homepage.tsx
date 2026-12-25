import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import type { ComponentType } from "react";
import { siteOrigin } from "../site-origin.ts";
import { Bento } from "./bento.tsx";
import { Console } from "./console.tsx";
import { features, hero, sections, signIn, site } from "./content/site.ts";
import type { SectionId } from "./content/types.ts";
import { Footer } from "./footer.tsx";
import { Hero } from "./hero.tsx";
import { HowItWorks } from "./how-it-works.tsx";
import "./landing.css";
import { Nav } from "./nav.tsx";
import { Pricing } from "./pricing.tsx";
import { Replay } from "./replay.tsx";

// The font files are in the repository, so a build needs no network. Their
// licenses are in fonts/OFL.txt.
const sans = localFont({
  src: "./fonts/InstrumentSans.woff2",
  variable: "--font-instrument-sans",
  weight: "400 700",
});
const ui = localFont({
  src: "./fonts/Inter.woff2",
  variable: "--font-inter",
  weight: "100 900",
});
// Instrument Sans redrawn with thinner horizontals and small flared serifs.
const display = localFont({
  src: "./fonts/LuxDisplay.woff2",
  variable: "--font-lux-display",
  weight: "400",
});

const picture = {
  url: "/landing/opengraph-image.jpg",
  width: 1200,
  height: 630,
  alt: hero.title.join(" "),
};

// "/" and "/home" show the same page, so both point search engines at "/".
export const homepageMetadata: Metadata = {
  title: site.title,
  description: site.description,
  applicationName: site.brand,
  alternates: { canonical: "/", types: { "text/plain": "/llms.txt" } },
  openGraph: {
    type: "website",
    url: "/",
    siteName: site.brand,
    title: site.title,
    description: site.description,
    images: [picture],
  },
  twitter: {
    card: "summary_large_image",
    title: site.title,
    description: site.description,
    images: [picture],
  },
};

export const homepageViewport: Viewport = { themeColor: "#040404" };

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
    <div
      className={`landing ${sans.variable} ${ui.variable} ${display.variable}`}
    >
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: structuredData }}
      />
      <Nav
        brand={site.brand}
        sections={sections}
        signIn={signIn}
        start={hero.cta}
      />
      <main>
        <Hero />
        {sections.map(({ id }) => {
          const Part = SECTIONS[id];
          return <Part key={id} />;
        })}
      </main>
      <Footer />
    </div>
  );
}
