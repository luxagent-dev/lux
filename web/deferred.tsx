import { Component, Suspense, type ReactNode } from "react";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { DialogFrame } from "./ui.tsx";
import { reportBrowserError } from "./browser-diagnostics.ts";
import { Pending, Placeholder, PlaceholderButton } from "./loading.tsx";

export function ViewFailure() {
  return (
    <Banner
      title="Could not load this view."
      variant="error"
      action={<Button onClick={() => window.location.reload()}>Reload</Button>}
    />
  );
}

// A dialog names itself while its code loads, so it never opens as "Loading".
type DeferredProps = {
  children: ReactNode;
  suspend?: boolean;
  /** Shown while the code loads, at the size of what it replaces. */
  placeholder?: ReactNode;
} & ({ close: () => void; title: string } | { close?: never; title?: never });

export class DeferredContent extends Component<
  DeferredProps,
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error) {
    reportBrowserError(error, "render");
  }

  render() {
    const reload = (
      <div className="load-failure">
        <p>This didn’t load. Reload the page to try again.</p>
        <Button onClick={() => window.location.reload()}>Reload</Button>
      </div>
    );
    const fallback = this.state.failed ? (
      this.props.close ? (
        reload
      ) : (
        <ViewFailure />
      )
    ) : (
      (this.props.placeholder ?? (
        <Pending
          label={this.props.title ? `Loading ${this.props.title}` : "Loading"}
        >
          <Placeholder width="64%" />
          <Placeholder width="42%" />
          {this.props.close ? <PlaceholderButton width={72} /> : null}
        </Pending>
      ))
    );
    const pending = this.props.close ? (
      <Dialog.Root
        open
        onOpenChange={(open) => {
          if (!open) this.props.close?.();
        }}
        // The second click of a double click lands outside this dialog.
        disablePointerDismissal={!this.state.failed}
      >
        <DialogFrame
          id="view-loading"
          title={this.props.title ?? ""}
          onClose={this.props.close}
        >
          {fallback}
        </DialogFrame>
      </Dialog.Root>
    ) : (
      fallback
    );
    if (this.props.suspend === false && !this.state.failed)
      return this.props.children;
    return this.state.failed ? (
      pending
    ) : (
      <Suspense fallback={pending}>{this.props.children}</Suspense>
    );
  }
}
