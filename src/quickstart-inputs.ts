import * as z from "zod";
export const quickstartInput = z
  .object({ prompt: z.string().trim().min(8).max(11500) })
  .strict();
