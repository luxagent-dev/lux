// Places one square cell per bug report. The 86 reports make Lux's eye: nine
// rows of these widths around a pupil.
const LID = [4, 10, 14, 18, 20, 18, 14, 10, 4];
const PUPIL = [0, 0, 4, 6, 6, 6, 4, 0, 0];
export const EYE = { columns: 20, rows: LID.length };

export type Spot = { x: number; y: number };

// Every place in the eye, from the edge of the pupil outward.
export const eyeSpots: Spot[] = LID.flatMap((width, y) =>
  Array.from({ length: width }, (_, index) => index)
    .filter((index) => Math.abs(index + 0.5 - width / 2) > PUPIL[y]! / 2)
    .map((index) => ({ x: (EYE.columns - width) / 2 + index, y })),
).sort((a, b) => fromCenter(a) - fromCenter(b));

export function fromCenter({ x, y }: Spot) {
  return Math.hypot((x + 0.5 - EYE.columns / 2) / 1.35, y + 0.5 - EYE.rows / 2);
}

// Rows of cells under each other, one block for each group.
export function groupSpots(
  sizes: number[],
  columns: number,
  labelRows: number,
) {
  let row = 0;
  const groups = sizes.map((size) => {
    const top = row;
    const start = row + labelRows;
    row = start + Math.ceil(size / columns);
    return {
      top,
      spots: Array.from({ length: size }, (_, index) => ({
        x: index % columns,
        y: start + Math.floor(index / columns),
      })),
    };
  });
  return { rows: row, groups };
}
