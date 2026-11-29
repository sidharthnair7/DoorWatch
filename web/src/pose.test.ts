import { describe, expect, it, vi } from "vitest";
vi.mock("@mediapipe/tasks-vision", () => ({}));
import { personBox } from "./pose";

const person = (x0: number, y0: number, x1: number, y1: number) => [
  { x: x0, y: y0 }, { x: x1, y: y0 }, { x: x0, y: y1 }, { x: x1, y: y1 },
];

describe("personBox", () => {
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
