import { z } from "zod";
import type { RunApiToken } from "./domain.ts";

// Selected API tokens the browser server adds to its HTTP requests. Each
// variable holds the provider's placeholder; the provider's proxy substitutes
// the secret only for HTTPS requests to the listed hosts.
export type NativeApiToken = {
  name: string;
  hosts: string[];
  variable: string;
};
const nativeApiTokenSchema = z.array(
  z
    .object({
      name: z.string().min(1),
      hosts: z.array(z.string().min(1)),
      variable: z.string().regex(/^LUX_TARGET_API_[A-F0-9]{16}$/),
    })
    .strict(),
);
export function nativeApiTokens(
  environment: Record<string, string | undefined>,
): RunApiToken[] {
  if (!environment.LUX_API_TOKENS) return [];
  return nativeApiTokenSchema
    .parse(JSON.parse(environment.LUX_API_TOKENS))
    .flatMap(({ name, hosts, variable }) => {
      const value = environment[variable];
      return value ? [{ name, hosts, value }] : [];
    });
}
