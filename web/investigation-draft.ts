import type { SimpleSchedule } from "./schedule-form.ts";

/** What someone entered in the form for a new investigation. */
export type InvestigationDraft = {
  address: string;
  repository?: string;
  branch: string;
  app: string;
  cost: string;
  minutes: string;
  when: "now" | "schedule";
  schedule: SimpleSchedule;
  zone: string;
};

const KEY = "lux-investigation-draft";

/** Keeps the fields in this tab while the person signs in again. */
export function saveInvestigationDraft(
  owner: string | undefined,
  draft: InvestigationDraft,
) {
  if (owner) sessionStorage.setItem(KEY, JSON.stringify({ owner, draft }));
}

/** The fields to put back, once. Another workspace's are thrown away. */
export function takeInvestigationDraft(owner: string) {
  const saved = sessionStorage.getItem(KEY);
  if (!saved) return undefined;
  sessionStorage.removeItem(KEY);
  try {
    const value = JSON.parse(saved) as {
      owner: string;
      draft: InvestigationDraft;
    };
    return value.owner === owner ? value.draft : undefined;
  } catch {
    return undefined;
  }
}
