export type PageKind = "project" | "agent" | "finding" | "check" | "run";
export type PageRecord = {
  kind: PageKind;
  key: string;
  id: string;
  title?: string;
};

export function stableRecordPath(
  workspace: string,
  { kind, key }: Pick<PageRecord, "kind" | "key">,
) {
  return `/${workspace}/${kind}/${key}`;
}
