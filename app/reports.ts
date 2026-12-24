// What the accuracy page knows about each bug report.
export type Report = {
  id: string;
  title: string;
  app: string;
  severity: "low" | "medium";
  result: "real" | "arguable" | "wrong";
  saw: string;
  why: string;
  // A detail the report got wrong, if any.
  wrongDetail?: string;
  // The replay of this bug on the bugs page.
  replay?: string;
};
export const RESULTS = {
  real: "Real bug",
  arguable: "Arguable",
  wrong: "Wrong",
} as const;
