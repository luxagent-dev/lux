import { Component, Suspense, type ReactNode } from "react";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Loader } from "@cloudflare/kumo/components/loader";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { DialogFrame } from "./ui.tsx";
import { reportBrowserError } from "./browser-diagnostics.ts";

export function ViewFailure() {
  return (
    <Banner
      title="Could not load this view."
      variant="error"
      action={<Button onClick={() => window.location.reload()}>Reload</Button>}
    />
  );
}

export class DeferredContent extends Component<
  { children: ReactNode; close?: () => void; suspend?: boolean },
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
      <Button onClick={() => window.location.reload()}>Reload</Button>
    );
    const fallback = this.state.failed ? (
      this.props.close ? (
        reload
      ) : (
        <ViewFailure />
      )
    ) : (
      <div role="status" aria-label="Loading">
        <Loader />
      </div>
    );
    const pending = this.props.close ? (
      <Dialog.Root
        open
        onOpenChange={(open) => {
          if (!open) this.props.close?.();
        }}
      >
        <DialogFrame
          id="view-loading"
          title={this.state.failed ? "Could not load" : "Loading"}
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
