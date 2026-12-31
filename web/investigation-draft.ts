import type { PaymentMethod } from "../src/domain.ts";
import type { ModelId } from "../src/models.ts";
import { repositoryUrl } from "../src/repository-address.ts";
import { parseCron } from "./schedule/schedule-form.ts";

// Only fields sent by the public investigation form. Never serialize dashboard
// state, request headers, credentials or a provider key alongside the draft.
export type Investigation = {
  repository: string;
  defaultBranch: string | null;
  model: ModelId;
  /** Set when a person chose them. Lux names other agents itself. */
  name?: string;
  manual?: boolean;
  input: {
    project: { origin: string };
    reuseProject: boolean;
    agent: {
      name?: string;
      branch?: string;
      maxMinutes: number;
      maxCostCents: number;
      cronExpression?: string;
      scheduleTimeZone?: string;
      schedulePaymentMethod?: PaymentMethod;
    };
  };
};
export type Pending = Investigation & {
  key: string;
  expires: number;
  edited?: Investigation;
};

export function settings({
  input,
  repository,
  defaultBranch,
  model,
  name,
  manual,
}: Investigation) {
  const { agent } = input;
  return {
    app:
      input.project.origin === repositoryUrl(repository)
        ? ""
        : input.project.origin,
    name,
    manual,
    branch: agent.branch || "",
    defaultBranch,
    cost: (agent.maxCostCents / 100).toFixed(2),
    minutes: String(agent.maxMinutes),
    schedule: agent.cronExpression
      ? parseCron(agent.cronExpression)
      : undefined,
    zone: agent.scheduleTimeZone,
    model,
    payment: agent.schedulePaymentMethod,
  };
}

const encode = (s: string) => new TextEncoder().encode(s);
const bytes = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function digest(s: string) {
  const data = await crypto.subtle.digest("SHA-256", encode(s));
  return Array.from(new Uint8Array(data), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

// Each tab remembers a concurrent save even if the first tab gets its answer
// and clears storage before this form is submitted. A newly opened form starts
// fresh. The lock protects only the short read/replace, never a network wait.
export async function investigationDraft(secret: string, repository: string) {
  const scope = await digest(secret);
  const slot =
    "lux-investigation:" + (await digest(scope + repository.toLowerCase()));
  const key = await crypto.subtle.importKey(
    "raw",
    bytes(secret),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  );
  let seen = localStorage.getItem(slot);
  const observe = (event: StorageEvent) => {
    if (event.key === slot && event.newValue) seen = event.newValue;
  };
  async function read(value: string | null): Promise<Pending | undefined> {
    if (!value) return;
    const { iv, data } = JSON.parse(value);
    const decrypted = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes(iv), additionalData: encode(slot) },
      key,
      bytes(data),
    );
    const pending: Pending = JSON.parse(new TextDecoder().decode(decrypted));
    if (pending.expires > Date.now()) return pending;
    if (localStorage.getItem(slot) === value) localStorage.removeItem(slot);
    seen = null;
  }
  async function write(pending: Pending) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: encode(slot) },
      key,
      encode(JSON.stringify(pending)),
    );
    const value = JSON.stringify({
      iv: btoa(String.fromCharCode(...iv)),
      data: btoa(String.fromCharCode(...new Uint8Array(encrypted))),
    });
    localStorage.setItem(slot, value);
    seen = value;
  }
  return {
    scope,
    watch() {
      window.addEventListener("storage", observe);
      return () => window.removeEventListener("storage", observe);
    },
    read: () => read(seen),
    claim(current: Investigation, retry?: Pending) {
      return navigator.locks.request(slot, async () => {
        const stored = localStorage.getItem(slot);
        const pending = await read(stored ?? seen);
        if (pending && pending.key !== retry?.key) {
          // Keep edits through session renewal without changing the request
          // that identifies the receipt. Never resurrect a cleared draft.
          if (stored) await write({ ...pending, edited: current });
          return { pending, check: true };
        }
        // Stay inside the 30-day receipt window. After a miss, an explicit
        // save still uses the same key in case the first request arrives late.
        const next: Pending = {
          ...current,
          key: pending?.key ?? crypto.randomUUID(),
          expires: pending?.expires ?? Date.now() + 29 * 86400000,
        };
        await write(next);
        return { pending: next, check: false };
      });
    },
    clear(pending: Pending) {
      return navigator.locks.request(slot, async () => {
        if ((await read(localStorage.getItem(slot)))?.key === pending.key)
          localStorage.removeItem(slot);
        seen = null;
      });
    },
  };
}
