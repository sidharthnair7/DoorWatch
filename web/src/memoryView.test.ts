import { describe, expect, it } from "vitest";
import { SIG, SIG_FIELDS, type Case } from "./memory";
import { caseColor, casePosition, COLORS, contactOf, discScale, FIELD, jitter, packageOf } from "./memoryView";

const sig = (pairs: [number, number][]) => { const s = SIG_FIELDS.map(() => 0); for (const [i, v] of pairs) s[i] = v; return s; };

describe("memory view layout (pure parts)", () => {
  it("x is time at the door, from one side of the field to the other", () => {
    expect(casePosition({ id: "a", sig: sig([[SIG.timePresent, 0]]) })[0]).toBe(-FIELD.width / 2);
    expect(casePosition({ id: "a", sig: sig([[SIG.timePresent, 1]]) })[0]).toBe(FIELD.width / 2);
  });

  it("y is contact: handle and window shares added, capped at 1", () => {
    expect(contactOf(sig([[SIG.triedHandle, 0.25], [SIG.lookingInWindow, 0.25]]))).toBe(0.5);
    expect(contactOf(sig([[SIG.triedHandle, 0.8], [SIG.lookingInWindow, 0.8]]))).toBe(1);
    expect(casePosition({ id: "a", sig: sig([[SIG.triedHandle, 1]]) })[1]).toBe(FIELD.height / 2);
  });

  it("z is the package: +1 taken, -1 dropped off, taking wins", () => {
    expect(packageOf(sig([[SIG.tookPackage, 1]]))).toBe(1);
    expect(packageOf(sig([[SIG.droppedOff, 1]]))).toBe(-1);
    expect(packageOf(sig([[SIG.tookPackage, 1], [SIG.droppedOff, 1]]))).toBe(1);
    expect(packageOf(sig([]))).toBe(0);
    const z = casePosition({ id: "a", sig: sig([[SIG.tookPackage, 1]]) })[2];
    expect(Math.abs(z - FIELD.depth / 2)).toBeLessThanOrEqual(0.35);
  });

  it("jitter is fixed per id and small", () => {
    expect(jitter("visit-1")).toBe(jitter("visit-1"));
    for (const id of ["a", "b", "visit-1", "3f2a9c1e-0000-4000-8000-000000000000"]) expect(Math.abs(jitter(id))).toBeLessThanOrEqual(0.35);
  });

  it("colour is the family's answer, size is the score", () => {
    expect(caseColor({ label: "REAL" } as Case)).toBe(COLORS.REAL);
    expect(caseColor({ label: "FINE" } as Case)).toBe(COLORS.FINE);
    expect(caseColor({ label: null } as Case)).toBe(COLORS.UNLABELLED);
    expect(discScale(0)).toBeLessThan(discScale(100));
    expect(discScale(500)).toBe(discScale(100));
  });
});
