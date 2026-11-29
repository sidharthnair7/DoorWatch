import { frameModel } from "./firebase";

export type Location = "DOOR" | "SIDE" | "AWAY" | "UNKNOWN";
const LOCATIONS: readonly Location[] = ["DOOR", "SIDE", "AWAY", "UNKNOWN"];

export type PackageAction = "NONE" | "PUTTING_DOWN" | "PICKING_UP" | "CARRYING";
const PACKAGE_ACTIONS: readonly PackageAction[] = ["NONE", "PUTTING_DOWN", "PICKING_UP", "CARRYING"];

export interface FrameObservation {
  capturedAt: string;
  personVisible: boolean;
  location: Location;
  /** What the person is doing with a package this frame. */
  packageAction: PackageAction;
  /** Kept for the UI and the API: true when packageAction is anything but NONE. */
  carryingPackage: boolean;
  /** A box or bag is sitting on the porch or doorstep (answered even when no one is there). */
  packageAtDoor: boolean;
  triedHandle: boolean;
  lookingInWindow: boolean;
  inferenceSource: "ON_DEVICE" | "IN_CLOUD";
  latencyMs: number;
}

export type ModelReading = Pick<FrameObservation, "personVisible" | "location" | "packageAction" | "carryingPackage" | "packageAtDoor" | "triedHandle" | "lookingInWindow">;

const PROMPT = `You are watching a home's front-door camera. Describe only what the person is DOING, never what they look like.
Answer for this single frame:
- personVisible: is a person in the frame?
- location: DOOR (at the front door or porch), SIDE (side of the house, a window, or heading around back), AWAY (on the sidewalk or leaving), UNKNOWN.
- packageAction, about a box, bag or food delivery:
  PUTTING_DOWN: bending or reaching down and setting it on the ground or step, or their hands are just letting go of it there.
  PICKING_UP: bending or reaching down and lifting one off the ground or step.
  CARRYING: holding one while standing or walking, with no clear put-down or pick-up.
  NONE: no package in their hands.
- packageAtDoor: is a box or bag sitting on the porch, step or ground near the door? Answer this even when no person is visible.
- triedHandle: is their hand on the door handle?
- lookingInWindow: are they peering into a window?
If no person is visible, set personVisible false, location UNKNOWN, packageAction NONE, the other person cues false, and still answer packageAtDoor.`;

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

  const packageAtDoor = bool(r.packageAtDoor);

  if (!r.personVisible) {
    return { personVisible: false, location: "UNKNOWN", packageAction: "NONE", carryingPackage: false, packageAtDoor, triedHandle: false, lookingInWindow: false };
  }
  // Older answers with only carryingPackage still read as CARRYING.
  const packageAction: PackageAction = PACKAGE_ACTIONS.includes(r.packageAction as PackageAction)
    ? (r.packageAction as PackageAction)
    : bool(r.carryingPackage) ? "CARRYING" : "NONE";
  return {
    personVisible: true,
    location,
    packageAction,
    carryingPackage: packageAction !== "NONE",
    packageAtDoor,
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
