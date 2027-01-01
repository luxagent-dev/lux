import { useSyncExternalStore } from "react";
import { SLOW_AFTER_MS } from "./loading.tsx";
import type { RequestFn } from "./model.ts";
import { readFailure, transientRead } from "./read-error.tsx";

type Kept = { value: unknown; at: number };
type Pending = { promise: Promise<unknown>; since: number };

/** What pages have read, so returning to one shows it at once. */
class KeptReads {
  private values = new Map<string, Kept>();
  private pending = new Map<string, Pending>();
  private listeners = new Set<() => void>();

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  get<T>(key: string) {
    return this.values.get(key)?.value as T | undefined;
  }
  /** Saves a newer value. A read that started before it no longer counts. */
  set(key: string, value: unknown) {
    this.pending.delete(key);
    this.values.set(key, { value, at: Date.now() });
    for (const listener of this.listeners) listener();
  }
  forget(key: string) {
    this.pending.delete(key);
    if (this.values.delete(key))
      for (const listener of this.listeners) listener();
  }
  /**
   * Reads again unless the value is newer than maxAge. Readers share a request
   * that is under way, until it is slow enough for a page to offer a retry.
   * A failed refresh leaves the value, unless access to it was refused.
   */
  read<T>(key: string, load: () => Promise<T>, maxAge = 0): Promise<T> {
    const kept = this.values.get(key);
    if (kept && Date.now() - kept.at < maxAge)
      return Promise.resolve(kept.value as T);
    const pending = this.pending.get(key);
    const reading =
      pending && Date.now() - pending.since < SLOW_AFTER_MS
        ? (pending.promise as Promise<T>)
        : this.renew(key, load);
    return reading.catch((cause: unknown) => {
      const value = this.get<T>(key);
      if (value === undefined) throw cause;
      return value;
    });
  }
  /** Always asks again, such as after a change. */
  renew<T>(key: string, load: () => Promise<T>): Promise<T> {
    const entry: Pending = { since: Date.now(), promise: Promise.resolve() };
    const promise = load().then(
      (value) => {
        if (this.pending.get(key) === entry) this.set(key, value);
        return value;
      },
      (cause: unknown) => {
        if (this.pending.get(key) === entry) {
          this.pending.delete(key);
          if (!transientRead(readFailure(cause).status)) this.forget(key);
        }
        throw cause;
      },
    );
    entry.promise = promise;
    this.pending.set(key, entry);
    return promise;
  }
}

// Each open workspace has its own request function, and so has each sign-in.
// What one of them read can never show in another.
const workspaces = new WeakMap<RequestFn, KeptReads>();
export function keptReads(request: RequestFn) {
  let reads = workspaces.get(request);
  if (!reads) workspaces.set(request, (reads = new KeptReads()));
  return reads;
}

/** The kept value of a key. Shows every later change to it. */
export function useKept<T>(request: RequestFn, key: string) {
  const reads = keptReads(request);
  return useSyncExternalStore(
    reads.subscribe,
    () => reads.get<T>(key),
    () => undefined,
  );
}
