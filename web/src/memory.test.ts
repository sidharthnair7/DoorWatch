import { describe, expect, it } from "vitest";
import type { FrameObservation } from "./analyze";
import { evaluate, type Verdict } from "./rules";
import {
  describeCase, distance, isNightAt, LABEL_TTL_MS, nearest, SIG, SIG_FIELDS, signature, toCase, toEvalCase, withinRadius, type Case,
} from "./memory";

const T0 = Date.parse("2026-11-29T14:00:00");
const DAY = 24 * 60 * 60 * 1000;

const frame = (sec: number, p: Partial<FrameObservation> = {}): FrameObservation => ({
  capturedAt: new Date(T0 + sec * 1000).toISOString(),
  personVisible: true,
  location: "DOOR",
  packageAction: "NONE",
  carryingPackage: false,
  packageAtDoor: false,
  triedHandle: false,
  lookingInWindow: false,
  inferenceSource: "ON_DEVICE",
  latencyMs: 0,
  ...p,
});

const noVerdict: Pick<Verdict, "signs" | "reasons"> = { signs: [], reasons: [] };
const opts = { rangBell: false, night: false };

const mk = (id: string, sig: number[], label: Case["label"], labelledAt = T0): Case => ({
  id, sig, level: "FLAGGED", flaggedBy: "SCORE", score: 70, signs: [], label, labelledAt, startedAt: labelledAt, source: "live",
});
const zero = () => SIG_FIELDS.map(() => 0);
const at = (i: number, v: number) => { const s = zero(); s[i] = v; return s; };

describe("signature", () => {
  it("has 9 named fields in a fixed order", () => {
    expect(SIG_FIELDS).toEqual(["timePresent", "atDoor", "atSide", "triedHandle", "lookingInWindow", "tookPackage", "droppedOff", "rangBell", "night"]);
    expect(SIG.tookPackage).toBe(5);
    expect(SIG.night).toBe(8);
  });

  it("time and shares come from visible frames only", () => {
    const obs = [
      frame(0), frame(10, { triedHandle: true }), frame(20, { location: "SIDE" }), frame(30, { location: "SIDE", lookingInWindow: true }),
      frame(32, { personVisible: false, location: "UNKNOWN" }), frame(34, { personVisible: false, location: "UNKNOWN" }),
    ];
    expect(signature(obs, noVerdict, opts)).toEqual([0.5, 0.5, 0.5, 0.25, 0.25, 0, 0, 0, 0]);
  });

  it("caps time present at 1 (60 seconds)", () => {
    expect(signature([frame(0), frame(120)], noVerdict, opts)[SIG.timePresent]).toBe(1);
  });

  it("no one visible gives all zeros except the context flags", () => {
    const s = signature([frame(0, { personVisible: false })], noVerdict, { rangBell: true, night: true });
    expect(s).toEqual([0, 0, 0, 0, 0, 0, 0, 1, 1]);
  });

  it("took package: a TAKE sign, a take reason, or a porch THEFT", () => {
    const obs = [frame(0), frame(5)];
    const take = { signs: [{ kind: "TAKE" as const, at: 0, why: "took a package" }], reasons: ["took a package"] };
    expect(signature(obs, take, opts)[SIG.tookPackage]).toBe(1);
    const porchReason = { signs: [], reasons: ["a package that was at the door was gone after they left (before/after check)"] };
    expect(signature(obs, porchReason, opts)[SIG.tookPackage]).toBe(1);
    expect(signature(obs, noVerdict, { ...opts, porch: "THEFT" })[SIG.tookPackage]).toBe(1);
    expect(signature(obs, noVerdict, { ...opts, porch: "NONE" })[SIG.tookPackage]).toBe(0);
  });

  it("dropped off: a confirmed put-down (2 frames in a row) or a porch DELIVERY", () => {
    const once = [frame(0, { packageAction: "PUTTING_DOWN" }), frame(2)];
    const twice = [frame(0, { packageAction: "PUTTING_DOWN" }), frame(2, { packageAction: "PUTTING_DOWN" })];
    expect(signature(once, noVerdict, opts)[SIG.droppedOff]).toBe(0);
    expect(signature(twice, noVerdict, opts)[SIG.droppedOff]).toBe(1);
    expect(signature(once, noVerdict, { ...opts, porch: "DELIVERY" })[SIG.droppedOff]).toBe(1);
  });

  it("matches what the rules saw on a real verdict", () => {
    const obs = [frame(0, { triedHandle: true }), frame(2, { triedHandle: true }), frame(4, { location: "SIDE" }), frame(6, { location: "SIDE" })];
    const v = evaluate({ observations: obs, bellPresses: [], ended: false });
    const s = signature(obs, v, { rangBell: false, night: isNightAt(T0) });
    expect(s[SIG.triedHandle]).toBe(0.5);
    expect(s[SIG.atSide]).toBe(0.5);
    expect(s.every((x) => x >= 0 && x <= 1)).toBe(true);
  });
});

describe("nearest", () => {
  it("uses only labelled cases, closest first, inside the radius, at most k", () => {
    const cases = [mk("a", at(0, 0.3), "FINE"), mk("b", at(0, 0.1), "REAL"), mk("c", at(0, 0.05), null), mk("d", at(0, 0.9), "FINE"), mk("e", at(0, 0.2), "FINE")];
    expect(nearest(zero(), cases, 5, 0.35, T0).map((c) => c.id)).toEqual(["b", "e", "a"]);
    expect(nearest(zero(), cases, 2, 0.35, T0).map((c) => c.id)).toEqual(["b", "e"]);
    expect(nearest(zero(), cases, 5, 0.15, T0).map((c) => c.id)).toEqual(["b"]);
  });

  it("ignores labels older than 60 days", () => {
    const fresh = mk("fresh", zero(), "REAL", T0 - 59 * DAY);
    const stale = mk("stale", zero(), "REAL", T0 - 61 * DAY);
    expect(nearest(zero(), [fresh, stale], 3, 0.35, T0).map((c) => c.id)).toEqual(["fresh"]);
    expect(LABEL_TTL_MS).toBe(60 * DAY);
  });

  it("falls back to the visit start when a label has no time", () => {
    const c = { ...mk("old", zero(), "FINE"), startedAt: T0 - 90 * DAY };
    delete c.labelledAt;
    expect(nearest(zero(), [c], 3, 0.35, T0)).toEqual([]);
  });

  it("distance is Euclidean over the 9 numbers", () => {
    expect(distance(zero(), at(3, 0.3))).toBeCloseTo(0.3);
    expect(distance(at(0, 1), at(1, 1))).toBeCloseTo(Math.SQRT2);
    expect(withinRadius(zero(), [mk("x", at(2, 0.2), "FINE")], 0.35, T0)[0].d).toBeCloseTo(0.2);
  });
});

describe("cases", () => {
  const v = evaluate({ observations: [frame(0, { triedHandle: true }), frame(2, { triedHandle: true })], bellPresses: [], ended: false });

  it("toCase keeps sign kinds only, never the reason text", () => {
    const c = toCase("v1", zero(), v, { startedAt: T0 });
    expect(c.signs).toEqual(["CONTACT"]);
    expect(c.label).toBeNull();
    expect(JSON.stringify(c)).not.toContain("handle");
  });

  it("describeCase rebuilds plain reasons from the numbers, with no em dashes", () => {
    const c: Case = { ...mk("v", [1, 0.5, 0.5, 0.5, 0, 1, 0, 1, 1], "REAL"), signs: ["CONTACT", "TAKE"] };
    const words = describeCase(c);
    expect(words).toEqual(["tried the door handle", "took a package", "rang the bell", "at night", "there 60 s or more"]);
    expect(words.join(" ")).not.toContain("—");
  });

  it("toEvalCase writes the fixture shape", () => {
    const e = toEvalCase("clip.webm", "SUSPICIOUS", zero(), v);
    expect(e).toEqual({ file: "clip.webm", truth: "SUSPICIOUS", sig: zero(), verdict: { level: v.level, flaggedBy: v.flaggedBy, score: v.score, signs: ["CONTACT"], reasons: v.reasons } });
  });

  it("isNightAt uses the rules' night window", () => {
    expect(isNightAt(Date.parse("2026-11-29T23:30:00"))).toBe(true);
    expect(isNightAt(Date.parse("2026-11-29T04:59:00"))).toBe(true);
    expect(isNightAt(Date.parse("2026-11-29T12:00:00"))).toBe(false);
  });
});
