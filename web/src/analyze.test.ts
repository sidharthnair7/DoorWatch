import { describe, expect, it, vi } from "vitest";

// analyze.ts imports the real Firebase setup; replace it so tests never touch the network.
vi.mock("./firebase", () => ({ frameModel: { generateContent: vi.fn() } }));

import { parseModelJson } from "./analyze";

describe("parseModelJson: trusting the model's answer", () => {
  it("reads a clean answer", () => {
    expect(parseModelJson('{"personVisible":true,"location":"SIDE","carryingPackage":false,"triedHandle":true,"lookingInWindow":false}'))
      .toEqual({ personVisible: true, location: "SIDE", carryingPackage: false, triedHandle: true, lookingInWindow: false });
  });

  it("strips a ```json code fence", () => {
    expect(parseModelJson('```json\n{"personVisible":false}\n```')?.personVisible).toBe(false);
  });

  it("returns null for text that isn't JSON", () => {
    expect(parseModelJson("I see a person at the door.")).toBeNull();
  });

  it("returns null for an empty answer", () => {
    expect(parseModelJson("")).toBeNull();
  });

  it("returns null for a JSON array or a bare value", () => {
    expect(parseModelJson("[1,2]")).toBeNull();
    expect(parseModelJson("true")).toBeNull();
    expect(parseModelJson("null")).toBeNull();
  });

  it("returns null when personVisible is missing or not a boolean", () => {
    expect(parseModelJson('{"location":"DOOR"}')).toBeNull();
    expect(parseModelJson('{"personVisible":"yes"}')).toBeNull();
  });

  it("unknown location becomes UNKNOWN", () => {
    expect(parseModelJson('{"personVisible":true,"location":"BACKYARD"}')?.location).toBe("UNKNOWN");
  });

  it("missing cue fields default to false, never true", () => {
    expect(parseModelJson('{"personVisible":true,"location":"DOOR"}'))
      .toEqual({ personVisible: true, location: "DOOR", carryingPackage: false, triedHandle: false, lookingInWindow: false });
  });

  it('string "true" is not treated as true', () => {
    expect(parseModelJson('{"personVisible":true,"location":"DOOR","triedHandle":"true"}')?.triedHandle).toBe(false);
  });

  it("no person means every cue is cleared, even if the model said otherwise", () => {
    expect(parseModelJson('{"personVisible":false,"location":"SIDE","triedHandle":true}'))
      .toEqual({ personVisible: false, location: "UNKNOWN", carryingPackage: false, triedHandle: false, lookingInWindow: false });
  });

  it("ignores extra fields the model invents (like appearance)", () => {
    const r = parseModelJson('{"personVisible":true,"location":"DOOR","hoodie":true,"skin":"x"}');
    expect(r).not.toHaveProperty("hoodie");
    expect(r).not.toHaveProperty("skin");
  });
});
