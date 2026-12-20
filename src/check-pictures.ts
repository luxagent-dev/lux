import { createHmac, timingSafeEqual } from "node:crypto";
import * as z from "zod";
import { appOrigin } from "./agent-oauth.ts";
import { ensure, UserError } from "./domain.ts";
import { screenshotSchema } from "./finding-report.ts";
import { pictureFrame } from "./picture-frame.ts";
import { database, PostgresStore } from "./postgres.ts";

// GitHub loads the pictures in a pull request comment without signing in. Each
// address is signed for one screenshot of one preview check. A preview check
// has no saved logins, so its pictures show only what the preview already
// shows to anyone with its address. The address stops working when the check
// or the evidence is deleted.

function signature(runId: string, evidenceId: string) {
  const secret = process.env.LUX_CSRF_SECRET;
  ensure(secret, "LUX_CSRF_SECRET is required.", 503);
  return createHmac("sha256", secret)
    .update(`check-picture:${runId}:${evidenceId}`)
    .digest("hex");
}

// GitHub cannot reach a server without a public HTTPS address.
export function checkPictureUrl(runId: string, evidenceId: string) {
  const origin = appOrigin();
  if (!origin.startsWith("https://")) return undefined;
  return `${origin}/api/check-picture/${runId}/${evidenceId}/${signature(runId, evidenceId)}`;
}

const FRAME_RATIO = 16 / 9;
const WIDTH = 1280;
const viewportSchema = z.object({
  width: z.number().positive(),
  height: z.number().positive(),
});
const uuid = z.uuid();

export async function readCheckPicture(
  runId: string,
  evidenceId: string,
  given: string,
) {
  const missing = new UserError("Picture not found.", 404);
  if (
    !uuid.safeParse(runId).success ||
    !uuid.safeParse(evidenceId).success ||
    !/^[a-f0-9]{64}$/.test(given) ||
    !timingSafeEqual(
      Buffer.from(given),
      Buffer.from(signature(runId, evidenceId)),
    )
  )
    throw missing;
  const check = (
    await database().query(
      "SELECT owner,result FROM lux_preview_checks WHERE run_id=$1",
      [runId],
    )
  ).rows[0] as
    | { owner: string; result: { earlier?: { evidenceId?: string }[] } | null }
    | undefined;
  if (!check) throw missing;
  const evidence = await new PostgresStore(check.owner).get(
    "evidence",
    evidenceId,
  );
  const viewport = viewportSchema.safeParse(evidence.observation.viewport);
  const screenshot = screenshotSchema.safeParse(
    evidence.observation.screenshot,
  );
  if (evidence.runId !== runId || !viewport.success || !screenshot.success)
    throw missing;
  const { width, height } = viewport.data;
  const { mark } = evidence.observation;
  const frame = mark
    ? pictureFrame(mark, width / height, FRAME_RATIO)
    : { x: 0, y: 0, w: 1, h: 1 };
  const view = [
    frame.x * width,
    frame.y * height,
    frame.w * width,
    frame.h * height,
  ];
  // Outline widths are in picture pixels, so undo the zoom.
  const unit = view[2]! / WIDTH;
  const fixed = check.result?.earlier?.some(
    (item) => item.evidenceId === evidenceId,
  );
  const outline = (color: string, stroke: number) =>
    mark
      ? `<rect x="${mark.x * width - 6 * unit}" y="${mark.y * height - 6 * unit}" width="${mark.w * width + 12 * unit}" height="${mark.h * height + 12 * unit}" rx="${10 * unit}" fill="none" stroke="${color}" stroke-width="${stroke * unit}"/>`
      : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${Math.round((WIDTH * view[3]!) / view[2]!)}" viewBox="${view.join(" ")}"><image width="${width}" height="${height}" href="data:${screenshot.data.mediaType};base64,${screenshot.data.data}"/>${outline("#171719", 9)}${outline(fixed ? "#22c58b" : "#ffce62", 5)}</svg>`;
}
