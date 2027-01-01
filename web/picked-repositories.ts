/**
 * The repositories that Findings is narrowed to, as the sidebar, the heading
 * and the address share them: their IDs joined with commas, or "" for all.
 */
export const pickedIds = (picked: string) => (picked ? picked.split(",") : []);

/** The same choice in a search for findings or a saved view. */
export function pickedQuery(picked: string) {
  const ids = pickedIds(picked);
  return {
    projectId: ids.length === 1 ? ids[0] : undefined,
    projectIds: ids.length > 1 ? ids : undefined,
  };
}

/** An app that nobody named is saved under its full address. */
export const repositoryName = (name: string) =>
  name.replace(/^https?:\/\//, "");
