import * as z from "zod";
export const httpUrl = z
  .string()
  .url()
  .refine((v) => {
    const u = new URL(v);
    return (
      ["http:", "https:"].includes(u.protocol) && !u.username && !u.password
    );
  }, "Use HTTP or HTTPS without credentials.");
