import { describe, expect, it } from "vitest";
import { evaluate, type VisitFacts } from "./rules";
import { RULES } from "./rulesConfig";
import type { FrameObservation, Location } from "./analyze";

// ---------- helpers ----------
// Local-time base dates so "night" doesn't depend on the machine's time zone.
const NIGHT = new Date(2026, 10, 28, 1, 0, 0).getTime(); // 1:00am
const DAY = new Date(2026, 10, 28, 14, 0, 0).getTime();  // 2:00pm
const sec = (s: number) => s * 1000;

type Cues = Partial<Pick<FrameObservation, "location" | "carryingPackage" | "packageAction" | "packageAtDoor" | "triedHandle" | "lookingInWindow" | "personVisible">>;

function frame(base: number, atSec: number, cues: Cues = {}): FrameObservation {
  return {
    capturedAt: new Date(base + sec(atSec)).toISOString(),
    personVisible: cues.personVisible ?? true,
    location: (cues.location ?? "DOOR") as Location,
    packageAction: cues.packageAction ?? (cues.carryingPackage ? "CARRYING" : "NONE"),
    carryingPackage: cues.carryingPackage ?? (cues.packageAction !== undefined && cues.packageAction !== "NONE"),
    packageAtDoor: cues.packageAtDoor ?? false,
    triedHandle: cues.triedHandle ?? false,
    lookingInWindow: cues.lookingInWindow ?? false,
    inferenceSource: "ON_DEVICE",
    latencyMs: 100,
  };
}

/** Frames every 2s from fromSec to toSec (inclusive) with the same cues. */
function frames(base: number, fromSec: number, toSec: number, cues: Cues = {}): FrameObservation[] {
  const out: FrameObservation[] = [];
  for (let s = fromSec; s <= toSec; s += 2) out.push(frame(base, s, cues));
  return out;
}

function visit(observations: FrameObservation[], extra: Partial<VisitFacts> = {}): VisitFacts {
  return { observations, bellPresses: [], ended: false, ...extra };
}

// ---------- the cases we agreed on ----------
describe("agreed cases", () => {
  it("pizza driver at 1am (package + bell, leaves) is NORMAL", () => {
    const v = evaluate(visit(frames(NIGHT, 0, 20, { carryingPackage: true }), { bellPresses: [NIGHT + sec(3)], ended: true }));
    expect(v.flagged).toBe(false);
    expect(v.level).toBe("NORMAL");
    expect(v.score).toBe(0);
  });

  it("burglar at 1am: lingers without bell, then side + window â†’ FLAGGED by signs", () => {
    const obs = [...frames(NIGHT, 0, 34), ...frames(NIGHT, 36, 44, { location: "SIDE", lookingInWindow: true })];
    const v = evaluate(visit(obs));
    expect(v.flagged).toBe(true);
    expect(v.flaggedBy).toBe("SIGNS");
    // window and side are confirmed on the same frame; window is CONTACT, side is PERIMETER
    expect(v.signs.map((s) => s.kind).sort()).toEqual(["CONTACT", "LINGER", "PERIMETER"]);
  });

  it("old weak spot: night, lingers 30s then tries the handle â†’ FLAGGED (was 65 points)", () => {
    const obs = [...frames(NIGHT, 0, 30), ...frames(NIGHT, 32, 34, { triedHandle: true })];
    const v = evaluate(visit(obs));
    expect(v.flagged).toBe(true);
    expect(v.flaggedBy).toBe("SIGNS");
    expect(v.score).toBe(65); // the score alone would have missed it
  });

  it("family home late with the tap: handle, straight in â†’ NORMAL", () => {
    const obs = [...frames(NIGHT, 0, 4, { triedHandle: true }), frame(NIGHT, 6), frame(NIGHT, 8, { personVisible: false })];
    const v = evaluate(visit(obs, { comingHomeUntil: NIGHT + sec(3600), ended: true }));
    expect(v.flagged).toBe(false);
    expect(v.signsNeeded).toBe(RULES.signsNeededWithInnocentSign);
    expect(v.score).toBe(0);
  });

  it("family home late without the tap: handle, straight in â†’ not flagged", () => {
    const obs = [...frames(NIGHT, 0, 4, { triedHandle: true }), frame(NIGHT, 6), frame(NIGHT, 8, { personVisible: false })];
    const v = evaluate(visit(obs, { ended: true }));
    expect(v.flagged).toBe(false);
    expect(v.score).toBe(5); // night 10 + handle 35 - straight in 40
  });

  it("fake courier: package, but lingers, tries handle and goes to the side â†’ FLAGGED", () => {
    const obs = [
      ...frames(NIGHT, 0, 30, { carryingPackage: true }),
      ...frames(NIGHT, 32, 34, { carryingPackage: true, triedHandle: true }),
      ...frames(NIGHT, 36, 40, { carryingPackage: true, location: "SIDE" }),
    ];
    const v = evaluate(visit(obs));
    expect(v.signsNeeded).toBe(2); // carrying is not innocent any more, only a put-down is
    expect(v.flagged).toBe(true);
    expect(v.flaggedBy).toBe("SIGNS");
  });

  it("real courier to the side door, waits 40s with the package â†’ not flagged (needs 3 signs)", () => {
    const obs = [...frames(DAY, 0, 10, { packageAction: "PUTTING_DOWN" }), ...frames(DAY, 12, 40, { carryingPackage: true, location: "SIDE" })];
    const v = evaluate(visit(obs));
    expect(v.signs.length).toBe(2);
    expect(v.flagged).toBe(false);
  });

  it("daytime neighbour who waits 40s at the door, no bell â†’ not flagged", () => {
    const v = evaluate(visit(frames(DAY, 0, 40)));
    expect(v.flagged).toBe(false);
    expect(v.score).toBe(20);
  });

  it("daytime peeking in a window and lingering â†’ FLAGGED (two different signs)", () => {
    const obs = [...frames(DAY, 0, 28), ...frames(DAY, 30, 34, { lookingInWindow: true })];
    expect(evaluate(visit(obs)).flaggedBy).toBe("SIGNS");
  });
});

// ---------- the two improvements ----------
describe("persistence: a sign needs 2 frames in a row", () => {
  it("one frame of 'tried handle' does not count", () => {
    const obs = [frame(DAY, 0), frame(DAY, 2, { triedHandle: true }), frame(DAY, 4)];
    const v = evaluate(visit(obs));
    expect(v.signs).toEqual([]);
    expect(v.score).toBe(0);
  });

  it("two frames of 'tried handle' in a row counts", () => {
    const obs = [frame(DAY, 0), frame(DAY, 2, { triedHandle: true }), frame(DAY, 4, { triedHandle: true })];
    expect(evaluate(visit(obs)).signs.map((s) => s.kind)).toEqual(["CONTACT"]);
  });

  it("alternating frames never confirm", () => {
    const obs = [0, 2, 4, 6, 8, 10].map((s, i) => frame(DAY, s, { location: i % 2 ? "SIDE" : "DOOR" }));
    expect(evaluate(visit(obs)).signs).toEqual([]);
  });

  it("a frame with no person breaks the run", () => {
    const obs = [frame(DAY, 0, { triedHandle: true }), frame(DAY, 2, { personVisible: false, triedHandle: true }), frame(DAY, 4, { triedHandle: true })];
    expect(evaluate(visit(obs)).signs).toEqual([]);
  });
});

describe("innocent signs raise the bar", () => {
  it("bell press raises signs needed to 3", () => {
    const v = evaluate(visit(frames(DAY, 0, 4), { bellPresses: [DAY + sec(1)] }));
    expect(v.signsNeeded).toBe(3);
    expect(v.innocent).toContain("rang the bell");
  });

  it("package must also be confirmed over 2 frames to count as innocent", () => {
    const obs = [frame(DAY, 0, { packageAction: "PUTTING_DOWN" }), frame(DAY, 2), frame(DAY, 4)];
    expect(evaluate(visit(obs)).signsNeeded).toBe(2);
  });

  it("a tap that expired before the visit doesn't help", () => {
    const v = evaluate(visit(frames(DAY, 0, 4), { comingHomeUntil: DAY - sec(1) }));
    expect(v.innocent).toEqual([]);
  });
});

describe("different kinds only", () => {
  it("handle + window are both CONTACT, so they count as one sign", () => {
    const obs = [...frames(DAY, 0, 4, { triedHandle: true }), ...frames(DAY, 6, 10, { lookingInWindow: true })];
    const v = evaluate(visit(obs));
    expect(v.signs.length).toBe(1);
    expect(v.flaggedBy).not.toBe("SIGNS");
    expect(v.score).toBe(60); // daytime: watching, not flagged
    expect(v.level).toBe("WATCHING");
  });

  it("the same combination at night reaches 70 and flags by SCORE", () => {
    const obs = [...frames(NIGHT, 0, 4, { triedHandle: true }), ...frames(NIGHT, 6, 10, { lookingInWindow: true })];
    const v = evaluate(visit(obs));
    expect(v.score).toBe(70);
    expect(v.flaggedBy).toBe("SCORE");
  });
});

describe("the 5-minute window", () => {
  it("two signs more than 5 minutes apart don't flag", () => {
    const obs = [...frames(DAY, 0, 30), ...frames(DAY, 330, 334, { location: "SIDE" })];
    const v = evaluate(visit(obs));
    expect(v.signs.length).toBe(2);
    expect(v.flaggedBy).not.toBe("SIGNS");
  });

  it("two signs exactly at the window edge still flag", () => {
    // linger confirms at 30s; side confirmed at 330s â†’ 300s apart = 5 minutes
    const obs = [...frames(DAY, 0, 326), ...frames(DAY, 328, 330, { location: "SIDE" })];
    expect(evaluate(visit(obs)).flaggedBy).toBe("SIGNS");
  });
});

describe("linger", () => {
  it("29 seconds is not lingering", () => {
    expect(evaluate(visit([frame(DAY, 0), frame(DAY, 29)])).signs).toEqual([]);
  });

  it("30 seconds is lingering", () => {
    expect(evaluate(visit([frame(DAY, 0), frame(DAY, 30)])).signs.map((s) => s.kind)).toEqual(["LINGER"]);
  });

  it("ringing the bell means it's not lingering", () => {
    const v = evaluate(visit(frames(DAY, 0, 60), { bellPresses: [DAY + sec(50)] }));
    expect(v.signs).toEqual([]);
  });
});

describe("came back", () => {
  it("within 30 minutes of a flagged visit adds points and a reason", () => {
    const v = evaluate(visit(frames(DAY, 0, 4), { lastFlaggedVisitEnd: DAY - sec(20 * 60) }));
    expect(v.score).toBe(25);
    expect(v.reasons).toContain("came back within 30 minutes of a flagged visit");
  });

  it("after 31 minutes it doesn't count", () => {
    const v = evaluate(visit(frames(DAY, 0, 4), { lastFlaggedVisitEnd: DAY - sec(31 * 60) }));
    expect(v.score).toBe(0);
  });
});

describe("straight in", () => {
  it("only applies once the visit has ended", () => {
    const obs = frames(DAY, 0, 6);
    expect(evaluate(visit(obs, { ended: false })).reasons).not.toContain("went straight in");
    expect(evaluate(visit(obs, { ended: true })).reasons).toContain("went straight in");
  });

  it("a fast grab-and-go at the door is not 'went straight in'", () => {
    const obs = [frame(DAY, 0), frame(DAY, 2, { packageAction: "PICKING_UP" }), frame(DAY, 4, { packageAction: "CARRYING" })];
    const v = evaluate(visit(obs, { ended: true }));
    expect(v.reasons).not.toContain("went straight in");
    expect(v.reasons).toContain("took a package");
  });

  it("a grab caught on one frame counts when they walk away next", () => {
    const obs = [frame(DAY, 0), frame(DAY, 5, { packageAction: "PICKING_UP" }), frame(DAY, 10, { location: "AWAY" })];
    expect(evaluate(visit(obs, { ended: true })).reasons).toContain("took a package");
  });

  it("a one-frame 'picking up' followed by standing there empty-handed doesn't count", () => {
    const obs = [frame(DAY, 0), frame(DAY, 5, { packageAction: "PICKING_UP" }), frame(DAY, 10)];
    expect(evaluate(visit(obs, { ended: false })).reasons).not.toContain("took a package");
  });

  it("doesn't apply if they went to the side", () => {
    const obs = [frame(DAY, 0), frame(DAY, 2, { location: "SIDE" }), frame(DAY, 4)];
    expect(evaluate(visit(obs, { ended: true })).reasons).not.toContain("went straight in");
  });
});

describe("edges and invariants", () => {
  it("empty visit is NORMAL with score 0", () => {
    const v = evaluate(visit([]));
    expect(v).toMatchObject({ level: "NORMAL", flagged: false, score: 0, signs: [] });
  });

  it("no person in any frame is NORMAL", () => {
    expect(evaluate(visit(frames(NIGHT, 0, 60, { personVisible: false }))).level).toBe("NORMAL");
  });

  it("score never goes above 100", () => {
    const obs = [...frames(NIGHT, 0, 30), ...frames(NIGHT, 32, 40, { location: "SIDE", triedHandle: true, lookingInWindow: true })];
    const v = evaluate(visit(obs, { lastFlaggedVisitEnd: NIGHT - sec(60) }));
    expect(v.score).toBe(100);
  });

  it("score never goes below 0", () => {
    const v = evaluate(visit(frames(DAY, 0, 4, { carryingPackage: true }), { bellPresses: [DAY], comingHomeUntil: DAY + sec(60), ended: true }));
    expect(v.score).toBe(0);
  });

  it("night window: 11pm counts, 5am does not", () => {
    const at11 = new Date(2026, 10, 28, 23, 0, 0).getTime();
    const at5 = new Date(2026, 10, 28, 5, 0, 0).getTime();
    expect(evaluate(visit(frames(at11, 0, 2))).reasons).toContain("at night");
    expect(evaluate(visit(frames(at5, 0, 2))).reasons).not.toContain("at night");
  });

  it("night alone never counts as a sign", () => {
    const v = evaluate(visit(frames(NIGHT, 0, 10)));
    expect(v.signs).toEqual([]);
    expect(v.level).toBe("NORMAL");
  });

  it("is pure: evaluating twice gives the same verdict", () => {
    const facts = visit([...frames(NIGHT, 0, 30), ...frames(NIGHT, 32, 34, { triedHandle: true })]);
    expect(evaluate(facts)).toEqual(evaluate(facts));
  });

  it("every flagged verdict explains itself", () => {
    const v = evaluate(visit([...frames(NIGHT, 0, 30), ...frames(NIGHT, 32, 34, { triedHandle: true })]));
    expect(v.reasons.length).toBeGreaterThan(0);
    expect(v.reasons).toContain("tried the door handle");
  });
});

// ---------- package theft (owner's decision: taking = strong sign, only a put-down is innocent) ----------
const gone = (base: number, from: number) => frames(base, from, from + 4, { personVisible: false, packageAtDoor: false });
const still = (base: number, from: number) => frames(base, from, from + 4, { personVisible: false, packageAtDoor: true });

describe("package theft", () => {
  it("porch thief in daylight: walks up, picks up the package, walks off, no bell -> FLAGGED", () => {
    const obs = [
      ...frames(DAY, 0, 4, { packageAtDoor: true }),
      frame(DAY, 6, { packageAction: "PICKING_UP", packageAtDoor: true }),
      frame(DAY, 8, { packageAction: "CARRYING" }),
      frame(DAY, 10, { packageAction: "CARRYING", location: "AWAY" }),
      ...gone(DAY, 12),
    ];
    const v = evaluate(visit(obs, { packageBeforeVisit: true, ended: true }));
    expect(v.flagged).toBe(true);
    expect(v.flaggedBy).toBe("SCORE");
    expect(v.signs.map((s) => s.kind)).toEqual(["TAKE"]);
    expect(v.reasons).toContain("took a package");
    expect(v.reasons).toContain("the package was gone after they left");
    expect(v.innocent).toEqual([]);
  });

  it("taking a package plus one other sign flags by signs", () => {
    const obs = [
      ...frames(DAY, 0, 34, { packageAtDoor: true }),
      frame(DAY, 36, { packageAction: "PICKING_UP" }),
      frame(DAY, 38, { packageAction: "CARRYING", location: "AWAY" }),
    ];
    const v = evaluate(visit(obs));
    expect(v.flaggedBy).toBe("SIGNS");
  });

  it("picking up alone is a sign worth 40 points (WATCHING, not flagged)", () => {
    const obs = [frame(DAY, 0, { packageAction: "PICKING_UP" }), frame(DAY, 2, { packageAction: "CARRYING" })];
    const v = evaluate(visit(obs));
    expect(v.score).toBe(RULES.points.tookPackage);
    expect(v.signs.map((s) => s.kind)).toEqual(["TAKE"]);
    expect(v.level).toBe("WATCHING");
  });

  it("one stray PICKING_UP frame does not count", () => {
    const obs = [frame(DAY, 0, { packageAction: "PICKING_UP" }), frame(DAY, 2), frame(DAY, 4)];
    expect(evaluate(visit(obs)).signs).toEqual([]);
  });

  it("package gone after the visit counts even if the pick-up was missed", () => {
    const obs = [...frames(DAY, 0, 6, { location: "AWAY" }), ...gone(DAY, 8)];
    const v = evaluate(visit(obs, { packageBeforeVisit: true, ended: true }));
    expect(v.reasons).toContain("a package at the door was gone after they left");
    expect(v.score).toBe(RULES.points.packageGone);
  });

  it("package still there after the visit is not theft", () => {
    const obs = [...frames(DAY, 0, 6, { location: "AWAY" }), ...still(DAY, 8)];
    expect(evaluate(visit(obs, { packageBeforeVisit: true, ended: true })).signs).toEqual([]);
  });

  it("courier drop-off: puts the package down, rings, leaves -> calm", () => {
    const obs = [
      ...frames(DAY, 0, 2, { packageAction: "CARRYING" }),
      ...frames(DAY, 4, 6, { packageAction: "PUTTING_DOWN", packageAtDoor: true }),
      frame(DAY, 8, { location: "AWAY", packageAtDoor: true }),
      ...still(DAY, 10),
    ];
    const v = evaluate(visit(obs, { packageBeforeVisit: false, bellPresses: [DAY + sec(5)], ended: true }));
    expect(v.flagged).toBe(false);
    expect(v.level).toBe("NORMAL");
    expect(v.innocent).toContain("dropped off a package");
  });

  it("courier drop-off at night with no bell stays calm", () => {
    const obs = [
      ...frames(NIGHT, 0, 2, { packageAction: "PUTTING_DOWN", packageAtDoor: true }),
      frame(NIGHT, 4, { location: "AWAY", packageAtDoor: true }),
      ...still(NIGHT, 6),
    ];
    const v = evaluate(visit(obs, { packageBeforeVisit: false, ended: true }));
    expect(v.flagged).toBe(false);
    expect(v.innocent).toContain("dropped off a package");
  });

  it("resident with a coming-home tap picks up their own parcel -> not flagged", () => {
    const obs = [
      ...frames(NIGHT, 0, 2, { packageAtDoor: true }),
      frame(NIGHT, 4, { packageAction: "PICKING_UP", packageAtDoor: true }),
      frame(NIGHT, 6, { packageAction: "CARRYING" }),
      ...gone(NIGHT, 8),
    ];
    const v = evaluate(visit(obs, { packageBeforeVisit: true, comingHomeUntil: NIGHT + sec(600), ended: true }));
    expect(v.flagged).toBe(false);
    expect(v.innocent).toContain("family said they're coming home late");
  });

  it("carrying a package is no longer an innocent sign", () => {
    const v = evaluate(visit(frames(DAY, 0, 4, { packageAction: "CARRYING" })));
    expect(v.innocent).toEqual([]);
    expect(v.signsNeeded).toBe(RULES.signsNeeded);
  });
});