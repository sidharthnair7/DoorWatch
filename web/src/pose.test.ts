import { describe, expect, it, vi } from "vitest";
vi.mock("@mediapipe/tasks-vision", () => ({}));
import { attachSkeletons, bodyBox, personBox } from "./pose";

const person = (x0: number, y0: number, x1: number, y1: number) => [
  { x: x0, y: y0 }, { x: x1, y: y0 }, { x: x0, y: y1 }, { x: x1, y: y1 },
];

describe("personBox (AI close-up)", () => {
  it("no one found: no zoom", () => {
    expect(personBox([])).toBeNull();
  });
  it("pads around a small person and stays inside the frame", () => {
    const b = personBox([person(0.4, 0.4, 0.5, 0.6)])!;
    expect(b.x).toBeLessThan(0.4);
    expect(b.x + b.w).toBeGreaterThan(0.5);
    expect(b.x).toBeGreaterThanOrEqual(0);
    expect(b.y + b.h).toBeLessThanOrEqual(1);
  });
  it("a person filling the frame: no zoom", () => {
    expect(personBox([person(0.05, 0.05, 0.95, 0.95)])).toBeNull();
  });
  it("two people: one box around both", () => {
    const b = personBox([person(0.1, 0.4, 0.2, 0.6), person(0.6, 0.4, 0.7, 0.6)])!;
    expect(b.x).toBeLessThan(0.1);
    expect(b.x + b.w).toBeGreaterThan(0.7);
  });
  it("ignores points outside the frame", () => {
    expect(personBox([[{ x: -1, y: 2 }, { x: 5, y: 5 }]])).toBeNull();
  });
});

describe("bodyBox", () => {
  it("ignores landmarks the model isn't sure about", () => {
    const lm = [...person(0.4, 0.4, 0.5, 0.6), { x: 0.95, y: 0.95, visibility: 0.1 }];
    expect(bodyBox(lm)!.x + bodyBox(lm)!.w).toBeLessThan(0.6);
  });
  it("too few confident points: no box", () => {
    expect(bodyBox([{ x: 0.5, y: 0.5 }])).toBeNull();
  });
});

describe("attachSkeletons (pose is optional decoration on detector boxes)", () => {
  const box = (x: number) => ({ x, y: 0.2, w: 0.2, h: 0.6 });
  const skel = (x: number) => person(x + 0.03, 0.3, x + 0.15, 0.75);

  it("each skeleton goes to the box that contains it", () => {
    const m = attachSkeletons([{ id: 1, box: box(0.1) }, { id: 2, box: box(0.6) }], [skel(0.6), skel(0.1)]);
    expect(m.get(1)![0].x).toBeCloseTo(0.13);
    expect(m.get(2)![0].x).toBeCloseTo(0.63);
  });
  it("a skeleton outside every box is dropped; boxes without a skeleton are fine", () => {
    const m = attachSkeletons([{ id: 1, box: box(0.1) }], [skel(0.6)]);
    expect(m.size).toBe(0);
  });
  it("no pose results: no skeletons", () => {
    expect(attachSkeletons([{ id: 1, box: box(0.1) }], []).size).toBe(0);
  });
  it("one skeleton per box", () => {
    const m = attachSkeletons([{ id: 1, box: box(0.1) }], [skel(0.1), skel(0.11)]);
    expect(m.size).toBe(1);
  });
});
