import { useEffect, useState } from "react";
import { Menu } from "./arc/menu.tsx";
import { Button } from "@cloudflare/kumo/components/button";

export function readFailure(cause: unknown, fallback = "The request failed.") {
  return {
    message: cause instanceof Error ? cause.message : fallback,
    status: (cause as { status?: number } | null)?.status,
  };
}

export function transientRead(status: number | undefined) {
  return (
    status === undefined || status === 408 || status === 429 || status >= 500
  );
}

export function useRead(
  load: ((signal: AbortSignal) => Promise<unknown>) | undefined,
  fallback = "The request failed.",
) {
  const [attempt, setAttempt] = useState(0);
  const [failure, setFailure] = useState<{
    load: typeof load;
    message: string;
    status?: number;
    attempt: number;
  }>();
  useEffect(() => {
    if (!load) {
      setFailure(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    void load(signal).then(
      () => {
        if (!signal.aborted) setFailure(undefined);
      },
      (cause: unknown) => {
        if (!signal.aborted)
          setFailure({
            load,
            attempt,
            ...readFailure(cause, fallback),
          });
      },
    );
    return () => controller.abort();
  }, [load, attempt, fallback]);
  if (!failure || failure.load !== load) return null;
  return {
    message: failure.message,
    status: failure.status,
    pending: attempt !== failure.attempt,
    retry: () => setAttempt(failure.attempt + 1),
  };
}

export function RetryButton({
  pending,
  retry,
  className,
  checking,
}: {
  pending: boolean;
  retry: () => void;
  className?: string;
  checking?: string;
}) {
  return (
    <Button
      type="button"
      className={className}
      variant="secondary"
      aria-disabled={pending}
      aria-busy={pending}
      onClick={() => {
        if (!pending) retry();
      }}
    >
      {pending && checking ? checking : "Try again"}
    </Button>
  );
}

export function ReadError({
  message,
  status,
  pending,
  retry,
  menu,
}: {
  message: string;
  status?: number;
  pending: boolean;
  retry: () => void;
  menu?: boolean;
}) {
  const detail =
    status === 403 &&
    message === "Your workspace role does not permit this operation."
      ? "Ask your Lux administrator for access."
      : message;
  const onClick = () => {
    if (!pending) retry();
  };
  if (menu)
    return (
      <>
        <Menu.Item disabled>
          <span className="read-error-message">{detail}</span>
        </Menu.Item>
        {status !== 403 && (
          <Menu.Item
            closeOnClick={false}
            aria-disabled={pending}
            aria-busy={pending}
            onClick={onClick}
          >
            Try again
          </Menu.Item>
        )}
      </>
    );
  return (
    <div className="read-error">
      <p role="alert" className="form-error read-error-message">
        {detail}
      </p>
      {status !== 403 && <RetryButton pending={pending} retry={retry} />}
    </div>
  );
}
