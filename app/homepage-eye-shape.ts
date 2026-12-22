// The shape of the homepage's pixel eye, in the drawing's own pixels.
// scripts/homepage-eye.ts draws it; homepage-ask.tsx closes its lids.
export const CELL = 12;
export const EYE_CENTER = { x: 720, y: 236 };
export const LID_A = 840;
export const LID_B = 480;
// 1 at the middle of the eye, 0 at its corners.
export const fold = (x: number) => 1 - ((x - EYE_CENTER.x) / LID_A) ** 2;
