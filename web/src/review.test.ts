import { describe, expect, it, vi } from "vitest";
import { buildIncidentReport, buildReviewPrompt, parseReview, pickFrames, reviewVisit, sha256Base64 } from "./review";
import type { FrameObservation } from "./analyze";
import type { Verdict } from "./rules";

const verdict = { score: 85, reasons: ["stayed over 30 seconds without ringing", "tried the door handle"] } as Verdict;
const obs = (s: number, cues: Partial<FrameObservation> = {}): FrameObservation => ({
  capturedAt: new Date(Date.UTC(2026, 10, 28, 6, 0, s)).toISOString(), personVisible: true, location: "DOOR",
  carryingPackage: false, packageAction: "NONE", packageAtDoor: false, triedHandle: false, lookingInWindow: false, inferenceSource: "ON_DEVICE", latencyMs: 1, ...cues,
});
const JPEG = btoa("fake-jpeg-bytes");

describe("buildReviewPrompt", () => {
  it("asks about package theft and names the package action per frame", () => {
    const p = buildReviewPrompt(verdict, [obs(0, { packageAction: "PICKING_UP", carryingPackage: true })]);
    expect(p).toContain("picking up a package");
    expect(p).toContain("package theft");
  });

  it("tells the model to judge behaviour, never appearance", () => {
    const p = buildReviewPrompt(verdict, [obs(0)]);
    expect(p).toMatch(/never describe or use appearance/i);
  });
  it("includes the reasons and the timeline", () => {
    const p = buildReviewPrompt(verdict, [obs(0), obs(2, { triedHandle: true })]);
    expect(p).toContain("tried the door handle");
    expect(p).toContain("hand on handle");
  });
  it("leaves out frames with no one in them", () => {
    expect(buildReviewPrompt(verdict, [obs(0, { personVisible: false })])).not.toContain("at UNKNOWN");
  });
});

describe("parseReview", () => {
  it("reads a clean answer", () => {
    expect(parseReview('{"verdict":"CONFIRMED","summary":"Tried the handle twice.","report":"At 1:04..."}'))
      .toEqual({ verdict: "CONFIRMED", summary: "Tried the handle twice.", report: "At 1:04..." });
  });
  it("strips a code fence", () => {
    expect(parseReview('```json\n{"verdict":"DOWNGRADED"}\n```')?.verdict).toBe("DOWNGRADED");
  });
  it("rejects an unknown verdict, so it can't be read as a confirmation", () => {
    expect(parseReview('{"verdict":"MAYBE"}')).toBeNull();
    expect(parseReview('{"verdict":"confirmed"}')).toBeNull();
  });
  it("rejects non-JSON", () => {
    expect(parseReview("Looks suspicious.")).toBeNull();
  });
  it("caps very long text", () => {
    expect(parseReview(JSON.stringify({ verdict: "CONFIRMED", summary: "x".repeat(1000) }))!.summary.length).toBe(300);
  });
});

describe("pickFrames", () => {
  it("keeps all frames when there are few", () => {
    expect(pickFrames([1, 2, 3])).toEqual([1, 2, 3]);
  });
  it("spreads 4 frames across a long visit and includes first and last", () => {
    const out = pickFrames([...Array(20).keys()]);
    expect(out).toHaveLength(4);
    expect(out[0]).toBe(0);
    expect(out[3]).toBe(19);
  });
});

describe("reviewVisit", () => {
  it("returns the cloud's opinion", async () => {
    const model = { generateContent: vi.fn().mockResolvedValue({ response: { text: () => '{"verdict":"CONFIRMED","summary":"s","report":"r"}' } }) };
    expect((await reviewVisit(model, verdict, [obs(0)], [JPEG]))?.verdict).toBe("CONFIRMED");
    const parts = model.generateContent.mock.calls[0][0];
    expect(parts.filter((p: { type: string }) => p.type === "inlineData")).toHaveLength(1);
  });
  it("cloud down: returns null and never throws, so the local decision stands", async () => {
    const model = { generateContent: vi.fn().mockRejectedValue(new Error("offline")) };
    await expect(reviewVisit(model, verdict, [obs(0)], [JPEG])).resolves.toBeNull();
  });
  it("sends at most 4 frames", async () => {
    const model = { generateContent: vi.fn().mockResolvedValue({ response: { text: () => '{"verdict":"DOWNGRADED"}' } }) };
    await reviewVisit(model, verdict, [obs(0)], Array(12).fill(JPEG));
    expect(model.generateContent.mock.calls[0][0].filter((p: { type: string }) => p.type === "inlineData")).toHaveLength(4);
  });
});

describe("incident report", () => {
  it("fingerprints each frame with SHA-256", async () => {
    // sha256("abc") is a published test vector
    expect(await sha256Base64(btoa("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
  it("records time zone, reasons, timeline and one hash per frame", async () => {
    const r = await buildIncidentReport("e1", verdict, [obs(0), obs(2, { triedHandle: true })], [JPEG, JPEG], null, new Date("2026-11-28T06:05:00Z"));
    expect(r.timeZone).toBeTruthy();
    expect(r.generatedAt).toBe("2026-11-28T06:05:00.000Z");
    expect(r.reasons).toEqual(verdict.reasons);
    expect(r.timeline[1].handle).toBe(true);
    expect(r.frames).toHaveLength(2);
    expect(r.frames[0].sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});
