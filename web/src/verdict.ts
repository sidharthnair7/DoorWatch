import type { ReviewModel } from "./review";

/**
 * Before/after package check.
 *
 * One still frame can't show which way a box is moving, so we never ask the model about motion.
 * We keep one frame a second while someone is around, and when they leave we send ONE cloud call
 * with labelled frames: BEFORE they arrived, two WHILE they were there, AFTER they left.
 * The model answers simple presence questions; the direction (theft vs delivery) is decided here, in code.
 */

export interface Snap { jpeg: string; t: number }

export interface Episode {
  before: Snap | null;   // last frame with no one in it, just before they arrived
  during: Snap[];        // frames while someone was there (thinned to stay small)
  after: Snap;           // first frame after they'd been gone long enough
  startedAt: number;
  endedAt: number;
}

/** Someone counts as gone after this long with no one in frame. */
export const GONE_AFTER_MS = 3000;
/** Keep at most this many "during" frames; older ones are thinned evenly. */
const MAX_DURING = 20;

/**
 * Feed it one frame a second plus "is anyone there?" (from the on-device tracker).
 * Returns a finished Episode when someone arrives and then leaves. Pure, so it's testable.
 */
export class EpisodeRecorder {
  private lastEmpty: Snap | null = null;
  private current: { before: Snap | null; during: Snap[]; startedAt: number; lastSeen: number } | null = null;

  push(snap: Snap, personPresent: boolean): Episode | null {
    if (personPresent) {
      if (!this.current) this.current = { before: this.lastEmpty, during: [], startedAt: snap.t, lastSeen: snap.t };
      this.current.lastSeen = snap.t;
      this.current.during.push(snap);
      if (this.current.during.length > MAX_DURING) {
        // drop every other frame, keeping first and last
        this.current.during = this.current.during.filter((_, i, a) => i % 2 === 0 || i === a.length - 1);
      }
      return null;
    }
    this.lastEmpty = snap;
    if (this.current && snap.t - this.current.lastSeen >= GONE_AFTER_MS) {
      const e: Episode = { before: this.current.before, during: this.current.during, after: snap, startedAt: this.current.startedAt, endedAt: snap.t };
      this.current = null;
      return e;
    }
    return null;
  }

  /**
   * The video ended (a recorded clip). If someone came and the last frame shows the porch empty,
   * close the visit now instead of waiting for GONE_AFTER_MS of footage that will never come.
   */
  finish(lastSnap: Snap, personPresent: boolean): Episode | null {
    if (!this.current || personPresent) return null;
    const e: Episode = { before: this.current.before, during: this.current.during, after: lastSnap, startedAt: this.current.startedAt, endedAt: lastSnap.t };
    this.current = null;
    return e;
  }

  /** Clears everything (e.g. a new clip or a camera cut). */
  reset(): void {
    this.lastEmpty = null;
    this.current = null;
  }
}

/** Two frames from the visit: one from the middle and the last one, where a grab usually shows. */
export function pickDuring(during: readonly Snap[]): Snap[] {
  if (during.length <= 2) return [...during];
  return [during[Math.floor((during.length - 1) / 2)], during[during.length - 1]];
}

export type Presence = "PRESENT" | "ABSENT" | "UNSURE";
export interface PackageAnswer {
  packageBefore: Presence;
  holdingBox: boolean;
  packageAfter: Presence;
}
export type PackageOutcome = "THEFT" | "DELIVERY" | "NONE" | "UNSURE";

export const VERDICT_PROMPT = `You are checking a home's front-door camera. The frames are in time order.
Judge only what is visible. Never describe appearance. Do not assume anyone is a delivery driver.
Ignore doormats, plant pots, bins and bags that are part of the porch.
Answer each question about each frame separately:
- packageBefore: in the BEFORE frame, is a box, parcel or delivery bag sitting on the ground, step or porch? PRESENT, ABSENT or UNSURE.
- holdingBox: in the DURING frames, is the person holding or carrying a box, parcel or delivery bag? true or false.
- packageAfter: in the AFTER frame, is a box, parcel or delivery bag sitting on the ground, step or porch? PRESENT, ABSENT or UNSURE.
Reply as JSON with exactly those three fields.`;

const PRESENCE: readonly Presence[] = ["PRESENT", "ABSENT", "UNSURE"];

export function parsePackageAnswer(text: string): PackageAnswer | null {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let r: Record<string, unknown>;
  try {
    r = JSON.parse(cleaned);
  } catch {
    return null;
  }
  if (typeof r !== "object" || r === null) return null;
  const pres = (v: unknown): Presence => (PRESENCE.includes(v as Presence) ? (v as Presence) : "UNSURE");
  return { packageBefore: pres(r.packageBefore), holdingBox: r.holdingBox === true, packageAfter: pres(r.packageAfter) };
}

/** The direction, decided in code from the presence answers. Unsure never counts as innocent. */
export function decidePackage(a: PackageAnswer): PackageOutcome {
  if (a.packageBefore === "PRESENT" && a.packageAfter === "ABSENT") return "THEFT";
  if (a.packageBefore === "ABSENT" && a.packageAfter === "PRESENT") return "DELIVERY";
  if (a.packageBefore === "ABSENT" && a.packageAfter === "ABSENT") return "NONE";
  if (a.packageBefore === "PRESENT" && a.packageAfter === "PRESENT") return "NONE";
  // One side unsure: a box in hand after a package was there earlier is still theft-shaped.
  if (a.packageBefore === "PRESENT" && a.holdingBox) return "THEFT";
  return "UNSURE";
}

const img = (data: string) => ({ type: "inlineData", inlineData: { mimeType: "image/jpeg", data } });
const secs = (ms: number) => (ms >= 0 ? "+" : "") + (ms / 1000).toFixed(1) + "s";

/** How many times the porch check asks. One answer can flip between runs, so the theft call is a majority vote. */
export const PORCH_VOTES = 3;

/** Per-question majority over the answers that came back. No majority on a presence question means UNSURE. */
export function majorityAnswer(answers: PackageAnswer[]): PackageAnswer {
  const n = answers.length;
  const presence = (key: "packageBefore" | "packageAfter"): Presence => {
    const counts = new Map<Presence, number>();
    for (const a of answers) counts.set(a[key], (counts.get(a[key]) ?? 0) + 1);
    for (const [v, c] of counts) if (c * 2 > n) return v;
    return "UNSURE";
  };
  return {
    packageBefore: presence("packageBefore"),
    holdingBox: answers.filter((a) => a.holdingBox).length * 2 > n,
    packageAfter: presence("packageAfter"),
  };
}

/**
 * Asks the cloud PORCH_VOTES times in parallel with the same labelled frames and takes the majority per question.
 * Returns null if there's no BEFORE frame or no answer came back.
 */
export async function checkPackage(
  model: ReviewModel,
  e: Episode,
  votes = PORCH_VOTES,
): Promise<{ answer: PackageAnswer; outcome: PackageOutcome; votes: PackageAnswer[] } | null> {
  if (!e.before) return null;
  const t0 = e.startedAt;
  const parts: unknown[] = [{ type: "text", text: VERDICT_PROMPT }];
  parts.push({ type: "text", text: `BEFORE frame, t=${secs(e.before.t - t0)}, before the person arrived:` }, img(e.before.jpeg));
  pickDuring(e.during).forEach((s, i) => parts.push({ type: "text", text: `DURING frame ${i + 1}, t=${secs(s.t - t0)}, person present:` }, img(s.jpeg)));
  parts.push({ type: "text", text: `AFTER frame, t=${secs(e.after.t - t0)}, after the person left:` }, img(e.after.jpeg));
  const results = await Promise.allSettled(Array.from({ length: votes }, () => model.generateContent(parts)));
  const answers: PackageAnswer[] = [];
  for (const r of results) {
    if (r.status !== "fulfilled") continue;
    try {
      const a = parsePackageAnswer(r.value.response.text());
      if (a) answers.push(a);
    } catch {
      // unreadable answer: it just doesn't vote
    }
  }
  if (answers.length === 0) return null;
  const answer = majorityAnswer(answers);
  return { answer, outcome: decidePackage(answer), votes: answers };
}
