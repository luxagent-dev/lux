import { digest } from "./secrets.ts";
import { ensure } from "./domain.ts";
// Call under the settings owner's transaction lock before saving.
export const settingRevision = (settings: unknown) =>
  digest(JSON.stringify(settings));
export function requireSettingRevision(
  settings: unknown,
  expected: string,
  message: string,
) {
  ensure(settingRevision(settings) === expected, message, 409);
}
