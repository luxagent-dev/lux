import {
  Component,
  Suspense,
  use,
  useLayoutEffect,
  type ComponentType,
  type ReactNode,
  type ReactPromise,
} from "react";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { DialogFrame } from "./dialog/dialog.tsx";
import { reportBrowserError } from "./browser-diagnostics.ts";
import { Pending, Placeholder, PlaceholderButton } from "./loading.tsx";

// The placeholders on screen that wait for code.
const waiting = new Set<() => void>();
function Waiting({ ready }: { ready: () => void }) {
  useLayoutEffect(() => {
    waiting.add(ready);
    return () => void waiting.delete(ready);
  }, [ready]);
  return null;
}

/**
 * Loads code once, for use(). Loaded code carries its status, so a later
 * caller gets it without suspending. Callers always call use(): skipping it
 * after the first load changes the hooks React replays and it warns.
 *
 * React keeps a placeholder up for 300 ms, even when the code arrives sooner.
 * DeferredContent is told when it arrives, so it can show the view at once.
 */
export function loadOnce<T>(load: () => Promise<T>) {
  let code: ReactPromise<T> | undefined;
  return () => {
    if (!code) {
      const loading = load();
      code = loading;
      void loading.then(
        (value) => {
          code = Object.assign(loading, {
            status: "fulfilled" as const,
            value,
          });
          for (const ready of waiting) ready();
        },
        () => {
          /* use() reports it where the view is shown. */
        },
      );
    }
    return code;
  };
}

/**
 * React's lazy, for a view inside DeferredContent. See loadOnce. Call ready()
 * once the code has loaded early, and the view opens without a placeholder.
 */
export function lazy<T extends ComponentType<never>>(
  load: () => Promise<{ default: T }>,
) {
  const code = loadOnce(load);
  const Deferred = (props: object) => {
    const View = use(code()).default as unknown as ComponentType<object>;
    return <View {...props} />;
  };
  // It takes the props of the view it loads.
  return Object.assign(Deferred as unknown as T, {
    ready: () => void code(),
  });
}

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

  // An ordinary update. React holds back only its own retry.
  ready = () => this.forceUpdate();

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
      <Suspense
        fallback={
          <>
            <Waiting ready={this.ready} />
            {pending}
          </>
        }
      >
        {this.props.children}
      </Suspense>
    );
  }
}
