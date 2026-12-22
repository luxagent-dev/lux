import * as z from "zod";
// Zod runs later checks on text that already failed .url(), so a check that
// calls new URL() would throw. abort stops at the first problem.
export const fullUrl = z.string().url({
  abort: true,
  error: "Use a full address, such as https://example.com.",
});
export const httpUrl = fullUrl.refine((v) => {
  const u = new URL(v);
  return ["http:", "https:"].includes(u.protocol) && !u.username && !u.password;
}, "Use HTTP or HTTPS without credentials.");
