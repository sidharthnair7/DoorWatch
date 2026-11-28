import { frameModel } from "./firebase";

export type Location = "DOOR" | "SIDE" | "AWAY" | "UNKNOWN";
const LOCATIONS: readonly Location[] = ["DOOR", "SIDE", "AWAY", "UNKNOWN"];

export interface FrameObservation {
  capturedAt: string;
  personVisible: boolean;
  location: Location;
  carryingPackage: boolean;
  triedHandle: boolean;
  lookingInWindow: boolean;
  inferenceSource: "ON_DEVICE" | "IN_CLOUD";
  latencyMs: number;
}

export type ModelReading = Pick<FrameObservation, "personVisible" | "location" | "carryingPackage" | "triedHandle" | "lookingInWindow">;

const PROMPT = `You are watching a home's front-door camera. Describe only what the person is DOING, never what they look like.
Answer for this single frame:
- personVisible: is a person in the frame?
- location: DOOR (at the front door or porch), SIDE (side of the house, a window, or heading around back), AWAY (on the sidewalk or leaving), UNKNOWN.
- carryingPackage: are they holding a box, bag or food delivery?
- triedHandle: is their hand on the door handle?
- lookingInWindow: are they peering into a window?
If no person is visible, set personVisible false, location UNKNOWN and the rest false.`;

/**
 * Turns the model's text into a reading. Returns null if it can't be trusted,
 * so a garbled answer is skipped instead of being read as "no one there".
 */
export function parseModelJson(text: string): ModelReading | null {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let raw: unknown;
  try {
    raw = JSON.parse(cleaned);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.personVisible !== "boolean") return null;

  const bool = (v: unknown) => v === true; // anything but a real true is false
  const location = LOCATIONS.includes(r.location as Location) ? (r.location as Location) : "UNKNOWN";

  if (!r.personVisible) {
    return { personVisible: false, location: "UNKNOWN", carryingPackage: false, triedHandle: false, lookingInWindow: false };
  }
  return {
    personVisible: true,
    location,
    carryingPackage: bool(r.carryingPackage),
    triedHandle: bool(r.triedHandle),
    lookingInWindow: bool(r.lookingInWindow),
  };
}

/** Scores one frame. Returns null if the model's answer was unreadable. */
export async function analyzeFrame(jpegBase64: string): Promise<FrameObservation | null> {
  const capturedAt = new Date().toISOString();
  const t0 = performance.now();
  const result = await frameModel.generateContent([
    { type: "text", text: PROMPT },
    { type: "inlineData", inlineData: { mimeType: "image/jpeg", data: jpegBase64 } },
  ]);
  const latencyMs = Math.round(performance.now() - t0);
  const reading = parseModelJson(result.response.text());
  if (!reading) return null;
  return {
    capturedAt,
    ...reading,
    inferenceSource: result.response.inferenceSource === "on_device" ? "ON_DEVICE" : "IN_CLOUD",
    latencyMs,
  };
}
