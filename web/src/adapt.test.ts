import { describe, expect, it } from "vitest";
import type { SignKind, Verdict } from "./rules";
import { adapt, clampCfg, DEFAULT_CFG, FLOORS, REAL_MATCH_REASON } from "./adapt";
import { SIG, SIG_FIELDS, type Case } from "./memory";

const NOW = Date.parse("2026-11-29T15:00:00");
const DAY = 24 * 60 * 60 * 1000;

const verdict = (level: Verdict["level"], flaggedBy: Verdict["flaggedBy"], kinds: SignKind[], score = 70): Verdict => ({
  level,
  flagged: level === "FLAGGED",
  flaggedBy,
  score,
  signs: kinds.map((kind, i) => ({ kind, at: i, why: kind.toLowerCase() })),
  signsNeeded: 2,
  innocent: [],
  reasons: kinds.map((k) => k.toLowerCase()),
});

const zero = () => SIG_FIELDS.map(() => 0);
const sigWith = (pairs: [number, number][]) => { const s = zero(); for (const [i, v] of pairs) s[i] = v; return s; };
const shift = (d: number) => sigWith([[SIG.timePresent, d]]); // a signature exactly d away from zero()

let n = 0;
const kase = (sig: number[], label: Case["label"], labelledAt = NOW): Case => ({
  id: `c${n++}`, sig, level: "FLAGGED", flaggedBy: "SCORE", score: 70, signs: [], label, labelledAt, startedAt: labelledAt, source: "live",
});
const fines = (count: number, d = 0) => Array.from({ length: count }, () => kase(shift(d), "FINE"));

describe("floors", () => {
  it("a two-sign visit stays a full alarm with 10 FINE neighbours", () => {
    const v = verdict("FLAGGED", "SIGNS", ["LINGER", "PERIMETER"]);
    const r = adapt(v, zero(), fines(10), DEFAULT_CFG, NOW);
    expect(r.quiet).toBe(false);
    expect(r.change).toBeNull();
    expect(r.verdict.level).toBe("FLAGGED");
    expect(r.neighbours).toHaveLength(3);
  });

  it("two signs never go quiet even when the flag came from the score", () => {
    const v = verdict("FLAGGED", "SCORE", ["LINGER", "PERIMETER"]);
    expect(adapt(v, zero(), fines(10), DEFAULT_CFG, NOW).quiet).toBe(false);
  });

  it("a handle or package visit is never softened", () => {
    for (const kind of ["CONTACT", "TAKE"] as SignKind[]) {
      const r = adapt(verdict("FLAGGED", "SCORE", [kind]), zero(), fines(10), DEFAULT_CFG, NOW);
      expect(r.quiet, kind).toBe(false);
    }
    // Even an unconfirmed handle, window or take reading in the numbers keeps the siren.
    for (const i of [SIG.triedHandle, SIG.lookingInWindow, SIG.tookPackage]) {
      const sig = sigWith([[i, 0.1]]);
      const near = Array.from({ length: 10 }, () => kase(sig, "FINE"));
      expect(adapt(verdict("FLAGGED", "SCORE", []), sig, near, DEFAULT_CFG, NOW).quiet, SIG_FIELDS[i]).toBe(false);
    }
  });

  it("a flag from signs or the porch check is never softened", () => {
    expect(adapt(verdict("FLAGGED", "SIGNS", ["PERIMETER"]), zero(), fines(10), DEFAULT_CFG, NOW).quiet).toBe(false);
    expect(adapt(verdict("FLAGGED", "SIGNS", []), zero(), fines(10), DEFAULT_CFG, NOW).quiet).toBe(false);
  });

  it("softening never lowers the level and never changes the input", () => {
    const v = verdict("FLAGGED", "SCORE", ["PERIMETER"]);
    const copy = structuredClone(v);
    const r = adapt(v, zero(), fines(3), DEFAULT_CFG, NOW);
    expect(r.verdict.level).toBe("FLAGGED");
    expect(v).toEqual(copy);
  });

  it("a NORMAL visit is left alone", () => {
    const r = adapt(verdict("NORMAL", null, [], 0), zero(), [kase(zero(), "REAL")], DEFAULT_CFG, NOW);
    expect(r.change).toBeNull();
    expect(r.verdict.level).toBe("NORMAL");
  });
});

describe("soften", () => {
  it("a score-only flag among enough FINE visits goes quiet but stays flagged", () => {
    const v = verdict("FLAGGED", "SCORE", ["PERIMETER"]);
    const r = adapt(v, zero(), fines(3, 0.1), DEFAULT_CFG, NOW);
    expect(r).toMatchObject({ change: "SOFTENED", quiet: true, note: "like 3 visits you marked fine" });
    expect(r.verdict).toBe(v);
  });

  it("needs minFine FINE neighbours", () => {
    expect(adapt(verdict("FLAGGED", "SCORE", []), zero(), fines(2), DEFAULT_CFG, NOW).quiet).toBe(false);
  });

  it("any REAL in range blocks it, even outside the k closest", () => {
    const cases = [...fines(3, 0), kase(shift(0.3), "REAL")];
    expect(adapt(verdict("FLAGGED", "SCORE", []), zero(), cases, DEFAULT_CFG, NOW).quiet).toBe(false);
  });

  it("FINE visits outside the radius don't count", () => {
    expect(adapt(verdict("FLAGGED", "SCORE", []), zero(), fines(10, 0.4), DEFAULT_CFG, NOW).quiet).toBe(false);
  });
});

describe("escalate", () => {
  it("a WATCHING visit with a sign becomes FLAGGED when its closest match was confirmed REAL", () => {
    const v = verdict("WATCHING", null, ["LINGER"], 20);
    const r = adapt(v, zero(), [kase(shift(0.2), "REAL"), kase(shift(0.3), "FINE")], DEFAULT_CFG, NOW);
    expect(r.change).toBe("ESCALATED");
    expect(r.verdict.level).toBe("FLAGGED");
    expect(r.verdict.flagged).toBe(true);
    expect(r.verdict.flaggedBy).toBeNull(); // stays as the rules left it
    expect(r.verdict.reasons).toEqual(["linger", REAL_MATCH_REASON]);
    expect(r.note).toBe(REAL_MATCH_REASON);
    expect(v.level).toBe("WATCHING"); // input untouched
  });

  it("needs the REAL match within the radius", () => {
    const v = verdict("WATCHING", null, ["LINGER"], 20);
    expect(adapt(v, zero(), [kase(shift(0.45), "REAL")], DEFAULT_CFG, NOW).change).toBeNull();
    expect(adapt(v, zero(), [kase(shift(0.45), "REAL")], { ...DEFAULT_CFG, radius: 0.5 }, NOW).change).toBe("ESCALATED");
    // a wider radius from config is clamped to 0.5
    expect(adapt(v, zero(), [kase(shift(0.6), "REAL")], { ...DEFAULT_CFG, radius: 0.9 }, NOW).change).toBeNull();
  });

  it("a closer FINE wins over a REAL", () => {
    const v = verdict("WATCHING", null, ["LINGER"], 20);
    expect(adapt(v, zero(), [kase(shift(0.1), "FINE"), kase(shift(0.2), "REAL")], DEFAULT_CFG, NOW).change).toBeNull();
  });

  it("needs at least one sign", () => {
    const v = verdict("WATCHING", null, [], 45);
    expect(adapt(v, zero(), [kase(zero(), "REAL")], DEFAULT_CFG, NOW).change).toBeNull();
  });

  it("ignores unlabelled cases", () => {
    const v = verdict("WATCHING", null, ["LINGER"], 20);
    expect(adapt(v, zero(), [kase(zero(), null)], DEFAULT_CFG, NOW).change).toBeNull();
  });
});

describe("stale labels", () => {
  it("a REAL label older than 60 days no longer escalates", () => {
    const v = verdict("WATCHING", null, ["LINGER"], 20);
    expect(adapt(v, zero(), [kase(zero(), "REAL", NOW - 61 * DAY)], DEFAULT_CFG, NOW).change).toBeNull();
    expect(adapt(v, zero(), [kase(zero(), "REAL", NOW - 59 * DAY)], DEFAULT_CFG, NOW).change).toBe("ESCALATED");
  });

  it("FINE labels older than 60 days no longer soften", () => {
    const old = Array.from({ length: 5 }, () => kase(zero(), "FINE", NOW - 61 * DAY));
    expect(adapt(verdict("FLAGGED", "SCORE", []), zero(), old, DEFAULT_CFG, NOW).quiet).toBe(false);
  });
});

describe("clamps", () => {
  it("keeps radius <= 0.5, k in 1..5, minFine >= 2", () => {
    expect(clampCfg({ radius: 2, k: 0, minFine: 0 })).toEqual({ radius: 0.5, k: 1, minFine: 2 });
    expect(clampCfg({ radius: -1, k: 99, minFine: 7 })).toEqual({ radius: 0, k: 5, minFine: 7 });
    expect(clampCfg({ radius: NaN, k: Infinity, minFine: undefined })).toEqual({ ...DEFAULT_CFG });
    expect(clampCfg()).toEqual({ ...DEFAULT_CFG });
    expect(FLOORS).toEqual({ maxRadius: 0.5, minMinFine: 2, minK: 1, maxK: 5 });
  });

  it("adapt applies the clamps itself", () => {
    const v = verdict("FLAGGED", "SCORE", []);
    // minFine 1 is raised to 2: one FINE isn't enough, two are
    expect(adapt(v, zero(), fines(1), { ...DEFAULT_CFG, minFine: 1 }, NOW).quiet).toBe(false);
    expect(adapt(v, zero(), fines(2), { ...DEFAULT_CFG, minFine: 1 }, NOW).quiet).toBe(true);
    // k 50 is cut to 5 neighbours
    expect(adapt(v, zero(), fines(10), { ...DEFAULT_CFG, k: 50 }, NOW).neighbours).toHaveLength(5);
  });
});
