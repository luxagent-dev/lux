import type { Severity } from "./content/types.ts";

/** Public pages write a severity as a word, and the product stores it in lower case. */
export const levelOf = (severity: Severity) =>
  severity.toLowerCase() as Lowercase<Severity>;
