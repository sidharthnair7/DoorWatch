import type { Verdict } from "./rules";
import { SIG, withinRadius, type Case } from "./memory";

/**
 * Uses the family's answers on past visits to adjust a new verdict, inside fixed safety limits.
 * Retrieve the closest labelled visits, reuse their answer, never overrule the hard signs.
 *
 * Two directions:
 *  - ESCALATE: a WATCHING visit with at least one sign whose closest labelled match was confirmed REAL becomes FLAGGED.
 *  - SOFTEN: a flag raised only by the backup score, with no contact, no package taken and fewer than two signs,
 *    that sits among enough visits the family marked FINE (and no REAL one) stays FLAGGED and stored,
 *    but is marked `quiet` (a chime, not the siren). It is never cleared.
 */

export interface AdaptCfg {
  /** How close (Euclidean, in signature units) a past visit must be to count. */
  radius: number;
  /** How many of the closest labelled visits to use. */
  k: number;
  /** FINE neighbours needed before a score-only flag goes quiet. */
  minFine: number;
}

export const DEFAULT_CFG: Readonly<AdaptCfg> = Object.freeze({ radius: 0.35, k: 3, minFine: 3 });

/** Hard limits. Remote Config and callers can't go past these. */
export const FLOORS = Object.freeze({ maxRadius: 0.5, minMinFine: 2, minK: 1, maxK: 5 });

/** Any config, clamped to the floors. Missing or non-numeric values fall back to DEFAULT_CFG. */
export function clampCfg(cfg: Partial<AdaptCfg> = {}): AdaptCfg {
  const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);
  return {
    radius: Math.min(FLOORS.maxRadius, Math.max(0, num(cfg.radius, DEFAULT_CFG.radius))),
    k: Math.min(FLOORS.maxK, Math.max(FLOORS.minK, Math.round(num(cfg.k, DEFAULT_CFG.k)))),
    minFine: Math.max(FLOORS.minMinFine, Math.ceil(num(cfg.minFine, DEFAULT_CFG.minFine))),
  };
}

export const REAL_MATCH_REASON = "matches a visit you confirmed as real";

export interface Adapted {
  verdict: Verdict;
  change: "ESCALATED" | "SOFTENED" | null;
  /** True when the flag stands but should sound as a chime, not the siren. Never set on Verdict itself. */
  quiet: boolean;
  /** The closest labelled visits that were considered (at most k, all within radius). */
  neighbours: Case[];
  note: string | null;
}

/** True when nothing about the visit rules out going quiet. Checked on the signs and on the raw numbers. */
function mayGoQuiet(verdict: Verdict, sig: readonly number[]): boolean {
  if (verdict.flaggedBy !== "SCORE") return false;
  if (verdict.signs.length >= 2) return false;
  if (verdict.signs.some((s) => s.kind === "CONTACT" || s.kind === "TAKE")) return false;
  // Belt and braces: any handle, window or package-taken reading at all, even unconfirmed, keeps the siren.
  if ((sig[SIG.triedHandle] ?? 0) > 0 || (sig[SIG.lookingInWindow] ?? 0) > 0 || (sig[SIG.tookPackage] ?? 0) > 0) return false;
  return true;
}

export function adapt(verdict: Verdict, sig: readonly number[], cases: readonly Case[], cfg: Partial<AdaptCfg>, now: number): Adapted {
  const c = clampCfg(cfg);
  const near = withinRadius(sig, cases, c.radius, now);
  const top = near.slice(0, c.k);
  const neighbours = top.map((n) => n.c);
  const unchanged: Adapted = { verdict, change: null, quiet: false, neighbours, note: null };

  if (verdict.level === "WATCHING" && verdict.signs.length >= 1) {
    const real = top.find((n) => n.c.label === "REAL");
    const closerFine = real !== undefined && top.some((n) => n.c.label === "FINE" && n.d < real.d);
    if (real && !closerFine) {
      return {
        verdict: { ...verdict, level: "FLAGGED", flagged: true, reasons: [...verdict.reasons, REAL_MATCH_REASON] },
        change: "ESCALATED",
        quiet: false,
        neighbours,
        note: REAL_MATCH_REASON,
      };
    }
    return unchanged;
  }

  if (verdict.level === "FLAGGED" && mayGoQuiet(verdict, sig)) {
    const fine = top.filter((n) => n.c.label === "FINE").length;
    const anyReal = near.some((n) => n.c.label === "REAL"); // any REAL in range blocks it, not only in the top k
    if (fine >= c.minFine && !anyReal) {
      return { verdict, change: "SOFTENED", quiet: true, neighbours, note: `like ${fine} visits you marked fine` };
    }
  }

  return unchanged;
}
