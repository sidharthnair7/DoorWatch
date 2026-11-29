/**
 * Camera-cut detection for edited clips. Each processed frame is shrunk to a THUMB_W x THUMB_H
 * grayscale thumbnail; a big mean change from the previous thumbnail means a new shot, so the
 * tracker starts over instead of carrying (wrong) people across the cut. Pure, so it's tested.
 */

export const THUMB_W = 64;
export const THUMB_H = 36;
/** Mean absolute difference (0..1) above which two consecutive frames count as a cut. */
/** Measured on real clips (Nov 29): ordinary frames 0.003-0.01, camera cuts 0.13-0.62. */
export const CUT_THRESHOLD = 0.1;

/** RGBA pixels (as from getImageData) to 0..255 luma. */
export function toGray(rgba: ArrayLike<number>): Uint8Array {
  const n = Math.floor(rgba.length / 4);
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = Math.round(0.299 * rgba[i * 4] + 0.587 * rgba[i * 4 + 1] + 0.114 * rgba[i * 4 + 2]);
  }
  return out;
}

/** Mean absolute difference of two equal-size grayscale images, 0 (same) .. 1 (black vs white). */
export function frameDiff(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length || a.length === 0) return 1;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / (a.length * 255);
}

/** Mean brightness of a grayscale image, 0..1. */
export function brightness(gray: ArrayLike<number>): number {
  if (!gray.length) return 0;
  let sum = 0;
  for (let i = 0; i < gray.length; i++) sum += gray[i];
  return sum / (gray.length * 255);
}

/** True when `cur` is a different shot from `prev`. No previous frame is never a cut. */
export function isCut(prev: ArrayLike<number> | null, cur: ArrayLike<number>, threshold = CUT_THRESHOLD): boolean {
  return prev !== null && frameDiff(prev, cur) > threshold;
}
