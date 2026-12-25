import localFont from "next/font/local";
import type { ReactNode } from "react";
import "./landing.css";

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

/** The root of every public page. Its styles apply only inside it. */
export function Landing({ children }: { children: ReactNode }) {
  return (
    <div
      className={`landing ${sans.variable} ${ui.variable} ${display.variable}`}
    >
      {children}
    </div>
  );
}
