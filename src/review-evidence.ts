import * as z from "zod";

const https = z
  .string()
  .max(2000)
  .refine((value) => {
    try {
      const u = new URL(value);
      return u.protocol === "https:" && !u.username && !u.password;
    } catch {
      return false;
    }
  });
const box = z
  .object({
    x: z.number().min(0),
    y: z.number().min(0),
    width: z.number().positive(),
    height: z.number().positive(),
  })
  .refine((b) => b.x + b.width <= 100 && b.y + b.height <= 100);
const evidenceSchema = z.object({
  commit: z.string(),
  kind: z.enum(["image", "video"]).default("video"),
  before: https,
  after: https,
  summary: z.string().max(6000).default(""),
  steps: z.array(z.string().max(6000)).max(8).default([]),
  focus: z.object({ before: box, after: box }).optional(),
  moments: z
    .array(
      z.object({
        time: z.number().min(0).max(86400),
        label: z.string().trim().min(1).max(80),
      }),
    )
    .max(8)
    .optional(),
  examples: z
    .array(
      z.object({
        kind: z.enum(["image", "video"]),
        src: https,
        description: z.string().trim().min(1).max(6000),
      }),
    )
    .min(1)
    .max(8)
    .optional(),
});
export function reviewEvidence(body: string | undefined, sha: string) {
  try {
    const value = evidenceSchema.parse(
      JSON.parse(body?.match(/```patch-review\s*\n([\s\S]*?)\n```/)?.[1] || ""),
    );
    return value.commit === sha ? value : null;
  } catch {
    return null;
  }
}
