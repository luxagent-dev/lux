"use client";

import { useSyncExternalStore } from "react";

const nothing = () => () => {};

/** The year where the reader is. The page can come from a build of an earlier year. */
export function CurrentYear({ built }: { built: number }) {
  return useSyncExternalStore(
    nothing,
    () => new Date().getFullYear(),
    () => built,
  );
}
