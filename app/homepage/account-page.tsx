import type { ReactNode } from "react";
import "./landing.css";
import { LoadsAnew } from "./action-link.tsx";
import { BlackHole } from "./black-hole.tsx";
import { AccountFooter } from "./footer.tsx";
import { LogoBar, SiteBar } from "./site-bar.tsx";
import { typefaces } from "./fonts/typefaces.ts";

/**
 * The page around sign-in, sign-up and the other account forms. The form
 * starts at the same height on all of them, so moving between two of them
 * does not move the heading.
 */
export function AccountPage({
  hosted,
  signedIn,
  redirectUrl,
  children,
}: {
  /** A self-hosted server has only the logo in the bar, and no footer. */
  hosted: boolean;
  /** Someone who is signed in needs no links to sign in or sign up. */
  signedIn?: boolean;
  /** The bar's links to the other form keep it, as the form's own link does. */
  redirectUrl?: string;
  children: ReactNode;
}) {
  return (
    <div className={`landing ${typefaces}`} data-mode="dark">
      <LoadsAnew>
        {hosted && !signedIn ? (
          <SiteBar redirectUrl={redirectUrl} />
        ) : (
          <LogoBar />
        )}
      </LoadsAnew>
      <main
        id="content"
        data-account=""
        className="min-h-svh lg:grid lg:grid-cols-2"
      >
        <div className="flex min-h-svh min-w-0 flex-col px-5 pb-6 pt-16 sm:px-6 lg:px-8 lg:pb-8">
          <div
            data-scene-after
            className="mx-auto w-full max-w-[25rem] pb-12 pt-12 sm:pt-[max(3rem,13svh)]"
          >
            {children}
          </div>
          {hosted && (
            <LoadsAnew>
              <AccountFooter />
            </LoadsAnew>
          )}
        </div>
        <div className="p-4 pl-0 pt-16 max-lg:hidden">
          <div className="sticky top-16 isolate flex h-[calc(100svh-5rem)] items-center justify-center overflow-hidden rounded-[1.25rem] border border-line-strong bg-page">
            {/* wider than the panel, which cuts only the faint tips of the disk */}
            <BlackHole besideForm className="w-[150%] shrink-0" />
          </div>
        </div>
      </main>
    </div>
  );
}
