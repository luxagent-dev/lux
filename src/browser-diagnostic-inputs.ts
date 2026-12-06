import * as z from "zod";

// No exception text, page content, URLs, headers, or form values cross this
// boundary. Frames identify only application bundles and source positions.
export const browserDiagnosticSchema = z
  .object({
    kind: z.enum([
      "uncaught",
      "unhandled_rejection",
      "render",
      "resource",
      "request",
    ]),
    errorType: z.enum([
      "Error",
      "TypeError",
      "RangeError",
      "ReferenceError",
      "SyntaxError",
      "URIError",
      "AggregateError",
      "Unknown",
    ]),
    reason: z.enum([
      "undefined_property",
      "not_callable",
      "undefined_variable",
      "invalid_syntax",
      "chunk_load",
      "network",
      "unknown",
    ]),
    view: z.enum(["workspace", "reviews", "sign-in", "sign-up", "other"]),
    release: z.string().regex(/^(?:[a-f0-9]{40}|local)$/),
    frames: z
      .array(
        z
          .object({
            file: z
              .string()
              .max(200)
              .regex(
                /^\/(?:_next\/static\/|chunks\/)[A-Za-z0-9_./-]+\.(?:js|css)$|^\/app\.js$/,
              ),
            line: z.number().int().min(0).max(10000000),
            column: z.number().int().min(0).max(10000000),
          })
          .strict(),
      )
      .max(10),
    failedRequestId: z.uuid().optional(),
  })
  .strict();
export type BrowserDiagnostic = z.infer<typeof browserDiagnosticSchema>;
