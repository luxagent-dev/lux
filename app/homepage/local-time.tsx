"use client";

import { useSyncExternalStore } from "react";

const nothing = () => () => {};

/** A time today, or a date and time, in the reader's own time zone. */
export function LocalTime({ value }: { value: string }) {
  const local = useSyncExternalStore(
    nothing,
    () => true,
    () => false,
  );
  const date = new Date(value);
  const today = date.toDateString() === new Date().toDateString();
  return (
    <time dateTime={value} className="whitespace-nowrap">
      {local
        ? date.toLocaleString("en-US", {
            ...(today ? {} : { month: "long", day: "numeric" }),
            hour: "numeric",
            minute: "2-digit",
          })
        : `${value.slice(0, 16).replace("T", " ")} UTC`}
    </time>
  );
}
