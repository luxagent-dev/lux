import { readFile } from "node:fs/promises";
export { checkPage, expectUI } from "./ui-audit.ts";
export const uiPolicy = JSON.parse(await readFile("ui-policy.json", "utf8"));
