import { useEffect, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Banner } from "@cloudflare/kumo/components/banner";

export function useRead(
  load: ((signal: AbortSignal) => Promise<unknown>) | undefined,
  fallback = "The request failed.",
) {
  const [attempt, setAttempt] = useState(0);
  const [failure, setFailure] = useState<{
    load: typeof load;
    message: string;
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
            message: cause instanceof Error ? cause.message : fallback,
          });
      },
    );
    return () => controller.abort();
  }, [load, attempt, fallback]);
  if (!failure || failure.load !== load) return null;
  return {
    message: failure.message,
    pending: attempt !== failure.attempt,
    retry: () => setAttempt(failure.attempt + 1),
  };
}

export function ReadError({
  message,
  pending,
  retry,
  text,
  primary,
}: {
  message: string;
  pending: boolean;
  retry: () => void;
  text?: string;
  primary?: boolean;
}) {
  return (
    <>
      {text !== undefined ? (
        <p role="alert" className={text}>
          {message}
        </p>
      ) : (
        <Banner variant="error">{message}</Banner>
      )}
      <Button
        type="button"
        variant={primary ? "primary" : "secondary"}
        aria-disabled={pending}
        aria-busy={pending}
        onClick={() => {
          if (!pending) retry();
        }}
      >
        Try again
      </Button>
    </>
  );
}
