import { describe, expect, it } from "vitest";
import { brightness, CUT_THRESHOLD, frameDiff, isCut, THUMB_H, THUMB_W, toGray } from "./scene";

const N = THUMB_W * THUMB_H;
const flat = (v: number) => new Uint8Array(N).fill(v);

describe("scene cut detection", () => {
  it("the same frame is not a cut", () => {
    expect(frameDiff(flat(100), flat(100))).toBe(0);
    expect(isCut(flat(100), flat(100))).toBe(false);
  });
  it("small changes (someone moving, noise) are not a cut", () => {
    const a = flat(100);
    const b = flat(100);
    for (let i = 0; i < N / 4; i++) b[i] = 180; // a quarter of the frame changes a lot
    expect(isCut(a, b)).toBe(false);
  });
  it("a hard change of shot is a cut", () => {
    const a = new Uint8Array(N).map((_, i) => (i % THUMB_W < THUMB_W / 2 ? 20 : 230));
    const b = new Uint8Array(N).map((_, i) => (i % THUMB_W < THUMB_W / 2 ? 230 : 20));
    expect(frameDiff(a, b)).toBeGreaterThan(CUT_THRESHOLD);
    expect(isCut(a, b)).toBe(true);
  });
  it("the first frame is never a cut", () => {
    expect(isCut(null, flat(0))).toBe(false);
  });
  it("black vs white is the maximum difference", () => {
    expect(frameDiff(flat(0), flat(255))).toBe(1);
  });
  it("gray conversion and brightness", () => {
    const rgba = new Uint8ClampedArray([255, 255, 255, 255, 0, 0, 0, 255]);
    const g = toGray(rgba);
    expect(Array.from(g)).toEqual([255, 0]);
    expect(brightness(g)).toBeCloseTo(0.5);
  });
});
