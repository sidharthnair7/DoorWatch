import { describe, expect, it } from "vitest";
import { VisitTracker, EMPTY_FRAMES_TO_END } from "./visit";
import type { FrameObservation } from "./analyze";

const NIGHT = new Date(2026, 10, 28, 1, 0, 0).getTime();

function f(atSec: number, cues: Partial<FrameObservation> = {}): FrameObservation {
  return {
    capturedAt: new Date(NIGHT + atSec * 1000).toISOString(),
    personVisible: true,
    location: "DOOR",
    carryingPackage: false, packageAction: "NONE", packageAtDoor: false,
    triedHandle: false,
    lookingInWindow: false,
    inferenceSource: "ON_DEVICE",
    latencyMs: 100,
    ...cues,
  };
}

let n = 0;
const ids = () => `visit-${++n}`;

describe("VisitTracker", () => {
  it("ignores empty frames when no visit is open", () => {
    const t = new VisitTracker(ids);
    const u = t.add(f(0, { personVisible: false }));
    expect(u.visitId).toBeNull();
    expect(u.verdict).toBeNull();
  });

  it("starts a visit on the first person and ends it after 3 empty frames", () => {
    const t = new VisitTracker(ids);
    expect(t.add(f(0)).startedVisit).toBe(true);
    for (let i = 1; i < EMPTY_FRAMES_TO_END; i++) expect(t.add(f(i * 2, { personVisible: false })).endedVisit).toBe(false);
    const last = t.add(f(EMPTY_FRAMES_TO_END * 2, { personVisible: false }));
    expect(last.endedVisit).toBe(true);
    expect(t.currentVisitId).toBeNull();
  });

  it("a person reappearing before 3 empty frames keeps the same visit", () => {
    const t = new VisitTracker(ids);
    const id = t.add(f(0)).visitId;
    t.add(f(2, { personVisible: false }));
    expect(t.add(f(4)).visitId).toBe(id);
  });

  it("fires newlyFlagged once per visit, not on every frame", () => {
    const t = new VisitTracker(ids);
    const flags: boolean[] = [];
    for (let s = 0; s <= 30; s += 2) flags.push(t.add(f(s)).newlyFlagged);
    flags.push(t.add(f(32, { triedHandle: true })).newlyFlagged);
    flags.push(t.add(f(34, { triedHandle: true })).newlyFlagged); // second handle frame confirms â†’ flagged
    flags.push(t.add(f(36, { triedHandle: true })).newlyFlagged);
    flags.push(t.add(f(38, { triedHandle: true })).newlyFlagged);
    expect(flags.filter(Boolean).length).toBe(1);
  });

  it("remembers when a flagged visit ended, so a return within 30 min scores higher", () => {
    const t = new VisitTracker(ids);
    for (let s = 0; s <= 30; s += 2) t.add(f(s));
    t.add(f(32, { triedHandle: true }));
    t.add(f(34, { triedHandle: true }));
    for (let i = 1; i <= EMPTY_FRAMES_TO_END; i++) t.add(f(34 + i * 2, { personVisible: false }));
    expect(t.lastFlaggedVisitEnd).toBeDefined();

    const back = t.add(f(600)); // 10 minutes later
    expect(back.startedVisit).toBe(true);
    expect(back.verdict!.reasons).toContain("came back within 30 minutes of a flagged visit");
  });

  it("a bell press during the visit raises the bar", () => {
    const t = new VisitTracker(ids);
    t.add(f(0));
    t.pressBell(NIGHT + 1000);
    expect(t.add(f(2)).verdict!.signsNeeded).toBe(3);
  });

  it("a bell press up to a minute before the person appears still counts", () => {
    const t = new VisitTracker(ids);
    t.pressBell(NIGHT - 30_000);
    expect(t.add(f(0)).verdict!.innocent).toContain("rang the bell");
  });

  it("bell presses don't carry over to the next visit", () => {
    const t = new VisitTracker(ids);
    t.add(f(0));
    t.pressBell(NIGHT + 1000);
    for (let i = 1; i <= EMPTY_FRAMES_TO_END; i++) t.add(f(i * 2, { personVisible: false }));
    expect(t.add(f(300)).verdict!.innocent).not.toContain("rang the bell");
  });

  it("coming-home tap lowers the score for visits during the window", () => {
    const t = new VisitTracker(ids);
    t.comingHomeFor(2 * 3600_000, NIGHT - 1000);
    expect(t.add(f(0)).verdict!.innocent).toContain("family said they're coming home late");
  });

  it("remembers a package at the door before the visit and flags when it is gone after", () => {
    const t = new VisitTracker(ids);
    t.add(f(0, { personVisible: false, packageAtDoor: true }));
    t.add(f(2, { packageAtDoor: true }));
    t.add(f(4, { packageAction: "PICKING_UP", packageAtDoor: true }));
    t.add(f(6, { packageAction: "CARRYING", location: "AWAY" }));
    let last = t.add(f(8, { personVisible: false }));
    for (let i = 1; i < EMPTY_FRAMES_TO_END; i++) last = t.add(f(8 + i * 2, { personVisible: false }));
    expect(last.endedVisit).toBe(true);
    expect(last.verdict?.reasons).toContain("the package was gone after they left");
    expect(last.verdict?.flagged).toBe(true);
  });
});