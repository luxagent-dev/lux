import * as z from "zod";

export const feedbackSchema = z
  .object({
    kind: z.enum(["bug", "feature_request"]),
    message: z
      .string()
      .trim()
      .min(10)
      .max(5000)
      .describe(
        "What happened and what you expected, or what you need and why. Leave out passwords, tokens and other people's data.",
      ),
    runId: z.uuid().optional().describe("The Lux run this is about."),
    requestId: z
      .uuid()
      .optional()
      .describe("The requestId from the Lux error this is about."),
  })
  .strict();
