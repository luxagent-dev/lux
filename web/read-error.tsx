import { useEffect, useState } from "react";
import { Menu } from "./arc/menu.tsx";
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
  menu,
}: {
  message: string;
  pending: boolean;
  retry: () => void;
  text?: string;
  primary?: boolean;
  menu?: boolean;
}) {
  const onClick = () => {
    if (!pending) retry();
  };
  if (menu)
    return (
      <>
        <Menu.Item disabled>{message}</Menu.Item>
        <Menu.Item
          closeOnClick={false}
          aria-disabled={pending}
          aria-busy={pending}
          onClick={onClick}
        >
          Try again
        </Menu.Item>
      </>
    );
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
        onClick={onClick}
      >
        Try again
      </Button>
    </>
  );
}
