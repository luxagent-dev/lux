// How Lux builds and checks a repository when a project does not say. The
// settings schema and the settings screen both read these.
export const REPAIR_WORKSPACE_DEFAULTS = {
  startScript: "dev",
  checkScripts: ["test"],
  sourcePaths: ["src"],
} as const;
