import type { PictureMark } from "./domain.ts";

// One step of a test, as a saved screenshot. mark is the part it is about.
export type Picture = {
  evidenceId: string;
  caption?: string;
  mark?: PictureMark;
};

// Space around the mark, and the closest Lux zooms, as a share of the picture.
const ROOM_WIDE = 1.3;
const ROOM_TALL = 2.2;
// Screenshots have one pixel per point, so a closer view would blur.
const CLOSEST = 0.5;

// The part of a screenshot to show so the marked area is easy to read. Ratios
// are width divided by height. The result is in fractions of the screenshot
// and always lies inside it. The dashboard and the GitHub picture share it.
export function pictureFrame(
  mark: PictureMark,
  pictureRatio: number,
  frameRatio: number,
): PictureMark {
  // Work in units of the picture's height.
  const wanted = Math.max(
    mark.w * pictureRatio * ROOM_WIDE,
    mark.h * ROOM_TALL * frameRatio,
    CLOSEST * pictureRatio,
  );
  const wide = Math.min(wanted, pictureRatio, frameRatio);
  const w = wide / pictureRatio,
    h = wide / frameRatio;
  const inside = (center: number, size: number) =>
    Math.min(1 - size, Math.max(0, center - size / 2));
  return {
    x: inside(mark.x + mark.w / 2, w),
    y: inside(mark.y + mark.h / 2, h),
    w,
    h,
  };
}
