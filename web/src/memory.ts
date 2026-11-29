import type { FrameObservation } from "./analyze";
import type { Level, SignKind, Verdict } from "./rules";
import { RULES } from "./rulesConfig";
import type { PackageOutcome } from "./verdict";

/**
 * Case memory: case-based reasoning, not machine learning. Nothing is trained.
 * Each stored visit is reduced to 9 behaviour numbers (never a frame, never a description of the person),
 * the family's answer is kept beside it, and new visits are compared to the closest labelled ones.
 */

/** The 9 numbers in a behaviour signature, in order. Every one is 0..1. */
export const SIG_FIELDS = [
  "timePresent",      // seconds present / 60, capped at 1
  "atDoor",           // share of visible frames at the door
  "atSide",           // share of visible frames at the side of the house
  "triedHandle",      // share of visible frames with a hand on the handle
  "lookingInWindow",  // share of visible frames looking in a window
  "tookPackage",      // 1 if they took a package (TAKE sign, or the before/after check said THEFT)
  "droppedOff",       // 1 if they dropped one off (put-down confirmed, or the check said DELIVERY)
  "rangBell",         // 1 if the bell was pressed
  "night",            // 1 if the visit started at night
] as const;

export type SigField = (typeof SIG_FIELDS)[number];

/** Index of each field in a signature, e.g. sig[SIG.tookPackage]. */
export const SIG = Object.fromEntries(SIG_FIELDS.map((f, i) => [f, i])) as { readonly [K in SigField]: number };

export interface SignatureOpts {
  rangBell: boolean;
  night: boolean;
  /** The before/after porch check's answer for this visit, if it ran. */
  porch?: PackageOutcome | null;
}

const clamp01 = (x: number) => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0);
const round3 = (x: number) => Math.round(x * 1000) / 1000;

const TAKE_REASON = /took a package|package.*gone/i;

/** True when `test` held for framesToConfirm visible frames in a row (same rule as rules.ts). */
function confirmed(obs: readonly FrameObservation[], test: (o: FrameObservation) => boolean): boolean {
  let run = 0;
  for (const o of obs) {
    run = o.personVisible && test(o) ? run + 1 : 0;
    if (run >= RULES.framesToConfirm) return true;
  }
  return false;
}

/** The visit as 9 behaviour numbers in 0..1 (see SIG_FIELDS). */
export function signature(
  obs: readonly FrameObservation[],
  verdict: Pick<Verdict, "signs" | "reasons"> & Partial<Pick<Verdict, "innocent">>,
  opts: SignatureOpts,
): number[] {
  const visible = obs.filter((o) => o.personVisible);
  const n = visible.length;
  const share = (test: (o: FrameObservation) => boolean) => (n === 0 ? 0 : visible.filter(test).length / n);

  const seconds = n === 0 ? 0 : (Date.parse(visible[n - 1].capturedAt) - Date.parse(visible[0].capturedAt)) / 1000;
  const took =
    verdict.signs.some((s) => s.kind === "TAKE") || verdict.reasons.some((r) => TAKE_REASON.test(r)) || opts.porch === "THEFT";
  const dropped =
    confirmed(obs, (o) => o.packageAction === "PUTTING_DOWN") ||
    opts.porch === "DELIVERY" ||
    (verdict.innocent ?? []).includes("dropped off a package");

  const sig = [
    seconds / 60,
    share((o) => o.location === "DOOR"),
    share((o) => o.location === "SIDE"),
    share((o) => o.triedHandle),
    share((o) => o.lookingInWindow),
    took ? 1 : 0,
    dropped ? 1 : 0,
    opts.rangBell ? 1 : 0,
    opts.night ? 1 : 0,
  ];
  return sig.map((x) => round3(clamp01(x)));
}

/** Same night window as the rules (RULES.nightStartHour to nightEndHour, local time). */
export function isNightAt(ms: number): boolean {
  const h = new Date(ms).getHours();
  return h >= RULES.nightStartHour || h < RULES.nightEndHour;
}

export type CaseLabel = "REAL" | "FINE";

/** One remembered visit. Only these fields are ever stored: no frames, no images, no text about the person. */
export interface Case {
  id: string;
  sig: number[];
  level: Level;
  flaggedBy: Verdict["flaggedBy"];
  score: number;
  /** Sign kinds only (LINGER, CONTACT, PERIMETER, TAKE). */
  signs: string[];
  /** The before/after porch check's outcome (THEFT, DELIVERY, NONE, UNSURE), if it ran. */
  porch?: string;
  label: CaseLabel | null;
  labelledAt?: number;
  startedAt: number;
  source: "live" | "test";
}

/** Builds an unlabelled case from a verdict. Keeps sign kinds only, never the plain-language reasons. */
export function toCase(
  id: string,
  sig: number[],
  verdict: Pick<Verdict, "level" | "flaggedBy" | "score" | "signs">,
  opts: { startedAt: number; source?: "live" | "test"; porch?: PackageOutcome | null },
): Case {
  const c: Case = {
    id,
    sig: [...sig],
    level: verdict.level,
    flaggedBy: verdict.flaggedBy,
    score: verdict.score,
    signs: [...new Set(verdict.signs.map((s) => s.kind))],
    label: null,
    startedAt: opts.startedAt,
    source: opts.source ?? "live",
  };
  if (opts.porch) c.porch = opts.porch;
  return c;
}

/** Labels older than this are ignored, so an old answer can't steer today's alarms forever. */
export const LABEL_TTL_MS = 60 * 24 * 60 * 60 * 1000;

/** Straight-line distance between two signatures. */
export function distance(a: readonly number[], b: readonly number[]): number {
  let sum = 0;
  for (let i = 0; i < SIG_FIELDS.length; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    sum += d * d;
  }
  return Math.sqrt(sum);
}

function labelFresh(c: Case, now: number): boolean {
  if (c.label !== "REAL" && c.label !== "FINE") return false;
  const at = c.labelledAt ?? c.startedAt;
  return now - at <= LABEL_TTL_MS;
}

export interface Neighbour {
  c: Case;
  d: number;
}

/** Every labelled, fresh case within `radius`, closest first, with its distance. */
export function withinRadius(sig: readonly number[], cases: readonly Case[], radius: number, now: number): Neighbour[] {
  return cases
    .filter((c) => labelFresh(c, now))
    .map((c) => ({ c, d: distance(sig, c.sig) }))
    .filter((n) => n.d <= radius)
    .sort((a, b) => a.d - b.d);
}

/** The k closest labelled cases within `radius`. Unlabelled cases and labels older than 60 days are ignored. */
export function nearest(sig: readonly number[], cases: readonly Case[], k: number, radius: number, now: number): Case[] {
  return withinRadius(sig, cases, radius, now).slice(0, Math.max(0, k)).map((n) => n.c);
}

const SIGN_WORDS: Record<SignKind, string> = {
  LINGER: "stayed over 30 seconds without ringing",
  CONTACT: "tried the handle or looked in a window",
  PERIMETER: "went to the side of the house",
  TAKE: "took a package",
};

/** Plain-language reasons rebuilt from the stored numbers and sign kinds (for tooltips). */
export function describeCase(c: Case): string[] {
  const out: string[] = [];
  for (const s of c.signs) {
    if (s === "CONTACT") {
      out.push((c.sig[SIG.triedHandle] ?? 0) > 0 ? "tried the door handle" : "looked in a window");
    } else if (Object.hasOwn(SIGN_WORDS, s)) {
      out.push(SIGN_WORDS[s as SignKind]);
    }
  }
  if (c.porch === "THEFT" && !c.signs.includes("TAKE")) out.push("a package was gone after they left");
  if ((c.sig[SIG.droppedOff] ?? 0) >= 0.5) out.push("dropped off a package");
  if ((c.sig[SIG.rangBell] ?? 0) >= 0.5) out.push("rang the bell");
  if ((c.sig[SIG.night] ?? 0) >= 0.5) out.push("at night");
  const secs = Math.round((c.sig[SIG.timePresent] ?? 0) * 60);
  out.push(secs >= 60 ? "there 60 s or more" : `there about ${secs} s`);
  return out;
}

/** One clip in the memory evaluation fixture (web/src/__fixtures__/eval-cases.json). */
export interface EvalCase {
  file: string;
  truth: "SUSPICIOUS" | "INNOCENT";
  sig: number[];
  verdict: { level: Level; flaggedBy: Verdict["flaggedBy"]; score: number; signs: string[]; reasons: string[] };
}

/** Builds one fixture row from a clip-test result, so the clip test can save signatures for the evaluation. */
export function toEvalCase(file: string, truth: EvalCase["truth"], sig: number[], verdict: Verdict): EvalCase {
  return {
    file,
    truth,
    sig: [...sig],
    verdict: {
      level: verdict.level,
      flaggedBy: verdict.flaggedBy,
      score: verdict.score,
      signs: verdict.signs.map((s) => s.kind),
      reasons: [...verdict.reasons],
    },
  };
}
