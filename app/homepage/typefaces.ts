import localFont from "next/font/local";

// The font files are in the repository, so a build needs no network. Their
// licenses are in fonts/OFL.txt. Until a file loads, text shows in its stand-in from
// landing.css. The ones Next.js makes need Arial, which Linux and Android don't have.
const sans = localFont({
  src: "./fonts/InstrumentSans.woff2",
  variable: "--font-instrument-sans",
  adjustFontFallback: false,
  fallback: ["sans Fallback"],
  weight: "400 700",
});
const ui = localFont({
  src: "./fonts/Inter.woff2",
  variable: "--font-inter",
  adjustFontFallback: false,
  fallback: ["ui Fallback"],
  weight: "100 900",
});
// Instrument Sans redrawn with thinner horizontals and small flared serifs.
const display = localFont({
  src: "./fonts/LuxDisplay.woff2",
  variable: "--font-lux-display",
  adjustFontFallback: false,
  fallback: ["display Fallback"],
  weight: "400",
});

/** Goes on the `.landing` element of every page in this style. */
export const typefaces = `${sans.variable} ${ui.variable} ${display.variable}`;
