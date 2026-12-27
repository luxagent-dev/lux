import type { Grain, Photo } from "./photo-scene.tsx";

/** Photograph by Mark mc neill, Unsplash License: https://unsplash.com/photos/DtX6BlrJE6c */
export const southStack: Photo = {
  image: "/landing/footer/south-stack",
  aspect: 5000 / 3333,
  phoneCrop: [0.16, 0.2, 0.86, 1],
  lamp: [0.4805, 0.549],
  foot: 0.61,
  wide: { width: 1.24, height: 2.05, at: [0.56, 0.5] },
  phone: { width: 2.3, height: 0, px: 980, at: [0.52, -17.75] },
  night: 0.66,
  lit: 2.2,
  own: 0.75,
  beam: 0.75,
  lean: [0.42, 0.26],
  edges: [0.1, 0.05, 0.1, 0],
};
export const grain: Grain = { size: 4, depth: 0.28 };
