import { RULES } from "./rulesConfig";
import type { FrameObservation } from "./analyze";

/** The three kinds of suspicious sign. The same kind twice still counts once. */
export type SignKind = "LINGER" | "CONTACT" | "PERIMETER";

export interface Sign {
  kind: SignKind;
  at: number; // ms timestamp when the sign was confirmed
  why: string;
}

export interface VisitFacts {
  observations: FrameObservation[]; // one visit, oldest first, person visible in at least one
  bellPresses: number[];            // ms timestamps of doorbell presses during the visit
  comingHomeUntil?: number;         // ms timestamp the family's "coming home late" tap lasts until
  lastFlaggedVisitEnd?: number;     // ms timestamp the last flagged visit ended
  ended: boolean;                   // the person has left
}

export type Level = "NORMAL" | "WATCHING" | "FLAGGED";

export interface Verdict {
  level: Level;
  flagged: boolean;
  flaggedBy: "SIGNS" | "SCORE" | null;
  score: number;
  signs: Sign[];
  signsNeeded: number;
  innocent: string[];
  reasons: string[]; // plain language, shown to the family and stored with the event
}

const t = (o: FrameObservation) => Date.parse(o.capturedAt);

function isNight(ms: number): boolean {
  const h = new Date(ms).getHours();
  return h >= RULES.nightStartHour || h < RULES.nightEndHour;
}

/** First time `test` held for framesToConfirm frames in a row, or null. */
function firstConfirmed(obs: FrameObservation[], test: (o: FrameObservation) => boolean): number | null {
  let run = 0;
  for (const o of obs) {
    run = o.personVisible && test(o) ? run + 1 : 0;
    if (run >= RULES.framesToConfirm) return t(o);
  }
  return null;
}

export function evaluate(f: VisitFacts): Verdict {
  const obs = f.observations;
  const visible = obs.filter((o) => o.personVisible);
  if (visible.length === 0) {
    return { level: "NORMAL", flagged: false, flaggedBy: null, score: 0, signs: [], signsNeeded: RULES.signsNeeded, innocent: [], reasons: [] };
  }
  const start = t(visible[0]);
  const lastSeen = t(visible[visible.length - 1]);
  const now = t(obs[obs.length - 1]);
  const reasons: string[] = [];

  // --- Frame-based facts (each must hold for framesToConfirm frames in a row) ---
  const handleAt = firstConfirmed(obs, (o) => o.triedHandle);
  const windowAt = firstConfirmed(obs, (o) => o.lookingInWindow);
  const sideAt = firstConfirmed(obs, (o) => o.location === "SIDE");
  const packageAt = firstConfirmed(obs, (o) => o.carryingPackage);

  // --- Time-based facts ---
  const rang = f.bellPresses.length > 0;
  const lingerAt = !rang && now - start >= RULES.lingerMs ? start + RULES.lingerMs : null;
  const onlyAtDoor = visible.every((o) => o.location === "DOOR");
  const straightIn = f.ended && onlyAtDoor && lastSeen - start <= RULES.straightInMs;
  const comingHome = f.comingHomeUntil !== undefined && start <= f.comingHomeUntil;
  const cameBack = f.lastFlaggedVisitEnd !== undefined && start - f.lastFlaggedVisitEnd <= RULES.returnWindowMs && start >= f.lastFlaggedVisitEnd;
  const night = isNight(start);

  // --- Signs: different kinds only ---
  const signs: Sign[] = [];
  if (lingerAt !== null) signs.push({ kind: "LINGER", at: lingerAt, why: "stayed over 30 seconds without ringing" });
  const contactAt = [handleAt, windowAt].filter((x): x is number => x !== null).sort((a, b) => a - b)[0];
  if (contactAt !== undefined) {
    signs.push({ kind: "CONTACT", at: contactAt, why: contactAt === handleAt ? "tried the door handle" : "looked in a window" });
  }
  if (sideAt !== null) signs.push({ kind: "PERIMETER", at: sideAt, why: "went to the side of the house" });
  signs.sort((a, b) => a.at - b.at);

  // --- Innocent signs raise the bar ---
  const innocent: string[] = [];
  if (packageAt !== null) innocent.push("carrying a package");
  if (rang) innocent.push("rang the bell");
  if (comingHome) innocent.push("family said they're coming home late");
  const signsNeeded = innocent.length > 0 ? RULES.signsNeededWithInnocentSign : RULES.signsNeeded;

  // Enough different signs inside one window?
  let signsFlag = false;
  for (let i = 0; i + signsNeeded - 1 < signs.length; i++) {
    if (signs[i + signsNeeded - 1].at - signs[i].at <= RULES.signWindowMs) signsFlag = true;
  }

  // --- Backup score ---
  const p = RULES.points;
  let score = 0;
  if (handleAt !== null) score += p.triedHandle;
  if (sideAt !== null) score += p.side;
  if (windowAt !== null) score += p.lookingInWindow;
  if (cameBack) score += p.cameBack;
  if (lingerAt !== null) score += p.linger;
  if (night) score += p.night;
  if (straightIn) score += p.straightIn;
  if (comingHome) score += p.comingHome;
  if (packageAt !== null) score += p.package;
  if (rang) score += p.bell;
  score = Math.max(0, Math.min(100, score));

  for (const s of signs) reasons.push(s.why);
  if (cameBack) reasons.push("came back within 30 minutes of a flagged visit");
  if (night) reasons.push("at night");
  for (const i of innocent) reasons.push(i);
  if (straightIn) reasons.push("went straight in");

  const flaggedBy = signsFlag ? "SIGNS" : score >= RULES.flagAt ? "SCORE" : null;
  const flagged = flaggedBy !== null;
  const level: Level = flagged ? "FLAGGED" : score >= RULES.watchAt || signs.length > 0 ? "WATCHING" : "NORMAL";

  return { level, flagged, flaggedBy, score, signs, signsNeeded, innocent, reasons };
}
