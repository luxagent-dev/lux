import * as z from "zod";
import { httpUrl } from "./http-url.ts";
const origin = z
  .string()
  .max(2048)
  .refine((value) => {
    return httpUrl.safeParse(value).success && new URL(value).origin === value;
  }, "Use an exact HTTP or HTTPS origin.");
export const connectorInput = z
  .object({
    name: z.string().trim().min(1).max(100),
    origins: z
      .array(origin)
      .min(1)
      .max(100)
      .refine((values) => new Set(values).size === values.length),
    image: z
      .string()
      .regex(
        /^sha256:[a-f0-9]{64}$/,
        "Use an immutable Podman image ID (sha256:...).",
      ),
    capacity: z.number().int().min(1).max(5).default(1),
  })
  .strict();
export const connectorHeartbeatInput = z
  .object({
    acceptWork: z.boolean().default(true),
    installationId: z.uuid(),
    leaseId: z.uuid(),
    image: z.string().max(100),
    protocol: z.string().max(100),
    machines: z
      .array(
        z
          .object({
            runId: z.uuid(),
            attemptId: z.uuid(),
            id: z.string().regex(/^[a-f0-9]{12,64}$/),
            state: z.enum(["created", "started", "stopped"]),
          })
          .strict(),
      )
      .max(10),
  })
  .strict();
export type ConnectorSettings = z.infer<typeof connectorInput>;
export type ConnectorView = ConnectorSettings & {
  id: string;
  heartbeatAt: string | null;
  healthy: boolean;
  revokedAt: string | null;
  // The member who last created or rotated its token. Only administrators get
  // this, and it is empty when Lux can't tell.
  tokenCreatedBy?: { memberId: string; email: string | null } | null;
};
