import { describe, expect, it } from "vitest";
import { CONFIRM_HITS, iou, LOST_MS, STATIC_MS, Tracker, type Detection } from "./tracker";

const FRAME = 33;
const person = (x: number, score = 0.8, y = 0.3): Detection => ({ box: { x, y, w: 0.1, h: 0.3 }, score });

/** Runs one detection list per frame; returns the tracker. */
function run(frames: Detection[][], t = new Tracker(), start = 0): Tracker {
  frames.forEach((d, i) => t.update(d, start + i * FRAME));
  return t;
}

describe("iou", () => {
  it("same box is 1, disjoint is 0", () => {
    const b = { x: 0.1, y: 0.1, w: 0.2, h: 0.2 };
    expect(iou(b, b)).toBeCloseTo(1);
    expect(iou(b, { x: 0.5, y: 0.5, w: 0.1, h: 0.1 })).toBe(0);
  });
});

describe("Tracker", () => {
  it("a person is shown only after 3 consecutive hits", () => {
    const t = new Tracker();
    for (let i = 0; i < CONFIRM_HITS - 1; i++) {
      t.update([person(0.4)], i * FRAME);
      expect(t.tracks).toHaveLength(0);
    }
    t.update([person(0.4)], (CONFIRM_HITS - 1) * FRAME);
    expect(t.tracks).toHaveLength(1);
    expect(t.tracks[0].id).toBe(1);
  });

  it("a one-frame false positive never shows up and burns no id", () => {
    const t = run([[person(0.4)], [], [], [person(0.6)], [person(0.6)], [person(0.6)]]);
    expect(t.tracks.map((x) => x.id)).toEqual([1]);
  });

  it("no flicker through a 1-2 frame miss: same id, drawn as lost meanwhile", () => {
    const t = run([[person(0.4)], [person(0.41)], [person(0.42)]]);
    const id = t.tracks[0].id;
    t.update([], 3 * FRAME);
    expect(t.tracks).toHaveLength(1);
    expect(t.tracks[0].lost).toBe(true);
    t.update([], 4 * FRAME);
    t.update([person(0.45)], 5 * FRAME);
    expect(t.tracks).toHaveLength(1);
    expect(t.tracks[0].id).toBe(id);
    expect(t.tracks[0].lost).toBe(false);
  });

  it("a lost person is removed after the hold time", () => {
    const t = run([[person(0.4)], [person(0.4)], [person(0.4)]]);
    t.update([], 2 * FRAME + LOST_MS - 1);
    expect(t.tracks).toHaveLength(1);
    t.update([], 2 * FRAME + LOST_MS + 1);
    expect(t.tracks).toHaveLength(0);
  });

  it("expire() drops held tracks without a new frame", () => {
    const t = run([[person(0.4)], [person(0.4)], [person(0.4)]]);
    expect(t.expire(2 * FRAME + LOST_MS + 1)).toBe(true);
    expect(t.tracks).toHaveLength(0);
  });

  it("two people walking keep distinct, stable ids", () => {
    const frames: Detection[][] = [];
    for (let i = 0; i < 20; i++) frames.push([person(0.1 + i * 0.005), person(0.7 - i * 0.005)]);
    const t = run(frames);
    const ids = t.tracks.map((x) => x.id).sort();
    expect(ids).toEqual([1, 2]);
    const left = t.tracks.find((x) => x.box.x < 0.4)!;
    expect(left.id).toBe(1);
  });

  it("follows someone walking fast (prediction keeps the match)", () => {
    const frames: Detection[][] = [];
    for (let i = 0; i < 15; i++) frames.push([person(0.05 + i * 0.04)]);
    const t = run(frames);
    expect(t.tracks.map((x) => x.id)).toEqual([1]);
  });

  it("a low-score detection keeps a track alive but can't start one", () => {
    const t = new Tracker();
    run([[person(0.4, 0.3)], [person(0.4, 0.3)], [person(0.4, 0.3)], [person(0.4, 0.3)]], t);
    expect(t.tracks).toHaveLength(0);

    const u = run([[person(0.4)], [person(0.4)], [person(0.4)]]);
    for (let i = 3; i < 3 + Math.ceil((LOST_MS * 2) / FRAME); i++) u.update([person(0.4 + (i % 2) * 0.01, 0.3)], i * FRAME);
    expect(u.tracks).toHaveLength(1);
    expect(u.tracks[0].lost).toBe(false);
  });

  it("detections below the low threshold are ignored", () => {
    const t = run([[person(0.4)], [person(0.4)], [person(0.4)]]);
    t.update([person(0.4, 0.1)], 3 * FRAME);
    expect(t.tracks[0].lost).toBe(true);
  });

  it("a static squat box (a bush) is rejected after a while and doesn't come back", () => {
    const bush: Detection = { box: { x: 0.6, y: 0.6, w: 0.2, h: 0.15 }, score: 0.6 };
    const t = new Tracker();
    let now = 0;
    for (; now < 300; now += FRAME) t.update([bush], now);
    expect(t.tracks).toHaveLength(1); // looks like a person at first
    for (; now < STATIC_MS + 600; now += FRAME) t.update([bush], now);
    expect(t.tracks).toHaveLength(0);
    for (; now < STATIC_MS + 3000; now += FRAME) t.update([bush], now);
    expect(t.tracks).toHaveLength(0);
  });

  it("a person standing still (tall box) is not rejected", () => {
    const t = new Tracker();
    for (let now = 0; now < STATIC_MS * 2; now += FRAME) t.update([person(0.4)], now);
    expect(t.tracks).toHaveLength(1);
  });

  it("reset() at a cut clears everyone and ids start again at 1", () => {
    const t = run([[person(0.1), person(0.7)], [person(0.1), person(0.7)], [person(0.1), person(0.7)]]);
    expect(t.tracks).toHaveLength(2);
    t.reset();
    expect(t.tracks).toHaveLength(0);
    run([[person(0.4)], [person(0.4)], [person(0.4)]], t, 200);
    expect(t.tracks.map((x) => x.id)).toEqual([1]);
  });
});
