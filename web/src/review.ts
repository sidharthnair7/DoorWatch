import type { FrameObservation } from "./analyze";
import type { Verdict } from "./rules";

/** The minimal model surface the reviewer needs, so tests can pass a fake. */
export interface ReviewModel {
  generateContent(parts: unknown[]): Promise<{ response: { text(): string; inferenceSource?: string } }>;
}

export interface CloudReview {
  verdict: "CONFIRMED" | "DOWNGRADED";
  summary: string; // one line for the alert
  report: string;  // the incident report, plain text
}

export interface IncidentReport {
  eventId: string;
  generatedAt: string;
  timeZone: string;
  ruleScore: number;
  reasons: string[];
  cloud: CloudReview | null;
  timeline: { capturedAt: string; location: string; package: boolean; packageAction: string; handle: boolean; window: boolean; ranOn: string }[];
  frames: { index: number; sha256: string }[]; // fingerprints so anyone can check the frames weren't edited
}

const MAX_FRAMES = 4;

export function buildReviewPrompt(verdict: Verdict, timeline: readonly FrameObservation[]): string {
  const lines = timeline
    .filter((o) => o.personVisible)
    .map((o) => {
      const pkg = o.packageAction === "PICKING_UP" ? "picking up a package" : o.packageAction === "PUTTING_DOWN" ? "putting down a package"
        : o.packageAction === "CARRYING" ? "carrying a package" : null;
      const cues = [pkg, o.triedHandle && "hand on handle", o.lookingInWindow && "looking in window"]
        .filter(Boolean).join(", ");
      return `- ${o.capturedAt}: at ${o.location}${cues ? " (" + cues + ")" : ""}`;
    });
  return `You are giving a second opinion on a home door-camera visit that local rules flagged.
Judge only what the person DOES. Never describe or use appearance, clothing, skin, age or gender.
The rules flagged it because: ${verdict.reasons.join("; ")}.
Timeline from the on-device model:
${lines.join("\n")}
The attached frames are from this visit.
Check the packages too: compare the porch in the earliest and latest frames. If a package that was at the door is lifted and carried away, or is gone after the person leaves, without a bell press, that is package theft and counts as CONFIRMED. Setting a package down and leaving is a delivery.
Reply as JSON with:
- verdict: "CONFIRMED" if the behaviour looks like someone checking whether the home is empty trying to get in, or taking a package that is not theirs, "DOWNGRADED" if there is an ordinary explanation (a delivery being dropped off, a visitor, a resident going inside with their own parcel).
- summary: one short sentence for the family.
- report: a factual incident report (times, actions, where), no guesses about who the person is.`;
}

export function parseReview(text: string): CloudReview | null {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let raw: unknown;
  try {
    raw = JSON.parse(cleaned);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (r.verdict !== "CONFIRMED" && r.verdict !== "DOWNGRADED") return null;
  return {
    verdict: r.verdict,
    summary: typeof r.summary === "string" ? r.summary.slice(0, 300) : "",
    report: typeof r.report === "string" ? r.report.slice(0, 5000) : "",
  };
}

/** Evenly spaced frames, at most MAX_FRAMES, always including the last. */
export function pickFrames<T>(frames: readonly T[], max = MAX_FRAMES): T[] {
  if (frames.length <= max) return [...frames];
  const out: T[] = [];
  for (let i = 0; i < max; i++) out.push(frames[Math.round((i * (frames.length - 1)) / (max - 1))]);
  return out;
}

/**
 * Asks the cloud model for a second opinion. If the cloud is unreachable or answers badly,
 * returns null and the on-device decision stands (the alarm has already sounded locally).
 */
export async function reviewVisit(
  model: ReviewModel,
  verdict: Verdict,
  timeline: readonly FrameObservation[],
  framesJpeg: readonly string[],
): Promise<CloudReview | null> {
  try {
    const parts: unknown[] = [{ type: "text", text: buildReviewPrompt(verdict, timeline) }];
    for (const data of pickFrames(framesJpeg)) {
      parts.push({ type: "inlineData", inlineData: { mimeType: "image/jpeg", data } });
    }
    const result = await model.generateContent(parts);
    return parseReview(result.response.text());
  } catch {
    return null;
  }
}

export async function sha256Base64(base64: string): Promise<string> {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function buildIncidentReport(
  eventId: string,
  verdict: Verdict,
  timeline: readonly FrameObservation[],
  framesJpeg: readonly string[],
  cloud: CloudReview | null,
  now = new Date(),
): Promise<IncidentReport> {
  return {
    eventId,
    generatedAt: now.toISOString(),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    ruleScore: verdict.score,
    reasons: verdict.reasons,
    cloud,
    timeline: timeline.filter((o) => o.personVisible).map((o) => ({
      capturedAt: o.capturedAt, location: o.location, package: o.carryingPackage, packageAction: o.packageAction,
      handle: o.triedHandle, window: o.lookingInWindow, ranOn: o.inferenceSource,
    })),
    frames: await Promise.all(framesJpeg.map(async (f, index) => ({ index, sha256: await sha256Base64(f) }))),
  };
}
