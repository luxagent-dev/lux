import localFont from "next/font/local";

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

/** Goes on the `.landing` element of every page in this style. */
export const typefaces = `${sans.variable} ${ui.variable} ${display.variable}`;
