import { describe, expect, it, vi } from "vitest";
import { checkPackage, decidePackage, majorityAnswer, EpisodeRecorder, GONE_AFTER_MS, parsePackageAnswer, pickDuring, type Episode } from "./verdict";

const snap = (t: number) => ({ jpeg: btoa("f" + t), t });

describe("EpisodeRecorder", () => {
  it("records before, during and after for one visit", () => {
    const r = new EpisodeRecorder();
    expect(r.push(snap(0), false)).toBeNull();
    expect(r.push(snap(1000), false)).toBeNull();
    r.push(snap(2000), true);
    r.push(snap(3000), true);
    expect(r.push(snap(4000), false)).toBeNull(); // only just left
    const e = r.push(snap(3000 + GONE_AFTER_MS), false)!;
    expect(e.before!.t).toBe(1000);
    expect(e.during.map((s) => s.t)).toEqual([2000, 3000]);
    expect(e.after.t).toBe(3000 + GONE_AFTER_MS);
  });
  it("a short dropout doesn't split one visit into two", () => {
    const r = new EpisodeRecorder();
    r.push(snap(0), false);
    r.push(snap(1000), true);
    expect(r.push(snap(2000), false)).toBeNull();
    r.push(snap(3000), true);
    const e = r.push(snap(3000 + GONE_AFTER_MS), false)!;
    expect(e.during).toHaveLength(2);
  });
  it("keeps the 'during' list small on long visits", () => {
    const r = new EpisodeRecorder();
    r.push(snap(0), false);
    for (let t = 1000; t <= 120_000; t += 1000) r.push(snap(t), true);
    const e = r.push(snap(120_000 + GONE_AFTER_MS), false)!;
    expect(e.during.length).toBeLessThanOrEqual(21);
    expect(e.during[e.during.length - 1].t).toBe(120_000);
  });
  it("a clip that ends right after they leave still closes the visit", () => {
    const r = new EpisodeRecorder();
    r.push(snap(0), false);
    r.push(snap(1000), true);
    r.push(snap(2000), false); // left, but the clip ends before GONE_AFTER_MS
    const e = r.finish(snap(2500), false)!;
    expect(e.before!.t).toBe(0);
    expect(e.after.t).toBe(2500);
  });
  it("a clip that ends with the person still there doesn't close the visit", () => {
    const r = new EpisodeRecorder();
    r.push(snap(0), false);
    r.push(snap(1000), true);
    expect(r.finish(snap(2000), true)).toBeNull();
  });

  it("someone already there when watching starts has no BEFORE frame", () => {
    const r = new EpisodeRecorder();
    r.push(snap(0), true);
    expect(r.push(snap(GONE_AFTER_MS), false)!.before).toBeNull();
  });
});

describe("pickDuring", () => {
  it("takes the middle and the last frame", () => {
    expect(pickDuring([snap(1), snap(2), snap(3), snap(4), snap(5)]).map((s) => s.t)).toEqual([3, 5]);
  });
});

describe("decidePackage (direction decided in code)", () => {
  it("package there before, gone after: theft", () => {
    expect(decidePackage({ packageBefore: "PRESENT", holdingBox: true, packageAfter: "ABSENT" })).toBe("THEFT");
  });
  it("no package before, package after: delivery", () => {
    expect(decidePackage({ packageBefore: "ABSENT", holdingBox: true, packageAfter: "PRESENT" })).toBe("DELIVERY");
  });
  it("no package at all: nothing to do", () => {
    expect(decidePackage({ packageBefore: "ABSENT", holdingBox: false, packageAfter: "ABSENT" })).toBe("NONE");
  });
  it("unsure is never treated as innocent", () => {
    expect(decidePackage({ packageBefore: "UNSURE", holdingBox: false, packageAfter: "ABSENT" })).toBe("UNSURE");
  });
  it("package before, unsure after, box in hand: theft", () => {
    expect(decidePackage({ packageBefore: "PRESENT", holdingBox: true, packageAfter: "UNSURE" })).toBe("THEFT");
  });
});

describe("parsePackageAnswer", () => {
  it("reads a clean answer and treats anything odd as UNSURE", () => {
    expect(parsePackageAnswer('{"packageBefore":"PRESENT","holdingBox":true,"packageAfter":"maybe"}'))
      .toEqual({ packageBefore: "PRESENT", holdingBox: true, packageAfter: "UNSURE" });
  });
  it("rejects non-JSON", () => {
    expect(parsePackageAnswer("looks like theft")).toBeNull();
  });
});

describe("checkPackage", () => {
  const ep: Episode = { before: snap(0), during: [snap(1000), snap(2000), snap(3000)], after: snap(6000), startedAt: 1000, endedAt: 6000 };
  it("sends labelled BEFORE, 2 DURING and AFTER frames, asked 3 times", async () => {
    const model = { generateContent: vi.fn().mockResolvedValue({ response: { text: () => '{"packageBefore":"PRESENT","holdingBox":true,"packageAfter":"ABSENT"}' } }) };
    const r = await checkPackage(model, ep);
    expect(r!.outcome).toBe("THEFT");
    const parts = model.generateContent.mock.calls[0][0];
    expect(parts.filter((p: { type: string }) => p.type === "inlineData")).toHaveLength(4);
    expect(parts.map((p: { text?: string }) => p.text ?? "").join(" ")).toMatch(/BEFORE frame.*DURING frame 1.*DURING frame 2.*AFTER frame/s);
    expect(model.generateContent).toHaveBeenCalledTimes(3);
  });
  it("2 of 3 votes win: one flipped answer doesn't lose a theft", async () => {
    const theft = '{"packageBefore":"PRESENT","holdingBox":true,"packageAfter":"ABSENT"}';
    const miss = '{"packageBefore":"ABSENT","holdingBox":false,"packageAfter":"ABSENT"}';
    const texts = [theft, miss, theft];
    const model = { generateContent: vi.fn().mockImplementation(async () => ({ response: { text: () => texts.shift()! } })) };
    expect((await checkPackage(model, ep))!.outcome).toBe("THEFT");
  });
  it("one call failing still votes with the rest", async () => {
    const theft = '{"packageBefore":"PRESENT","holdingBox":false,"packageAfter":"ABSENT"}';
    const model = { generateContent: vi.fn().mockResolvedValueOnce({ response: { text: () => theft } }).mockRejectedValueOnce(new Error("429")).mockResolvedValueOnce({ response: { text: () => theft } }) };
    const r = await checkPackage(model, ep);
    expect(r!.outcome).toBe("THEFT");
    expect(r!.votes).toHaveLength(2);
  });
  it("no BEFORE frame: no call", async () => {
    const model = { generateContent: vi.fn() };
    expect(await checkPackage(model, { ...ep, before: null })).toBeNull();
    expect(model.generateContent).not.toHaveBeenCalled();
  });
  it("cloud down: null, never throws", async () => {
    const model = { generateContent: vi.fn().mockRejectedValue(new Error("offline")) };
    expect(await checkPackage(model, ep)).toBeNull();
  });
});

describe("majorityAnswer", () => {
  it("no majority on a presence question is UNSURE, never innocent", () => {
    const a = majorityAnswer([
      { packageBefore: "PRESENT", holdingBox: false, packageAfter: "ABSENT" },
      { packageBefore: "ABSENT", holdingBox: false, packageAfter: "PRESENT" },
    ]);
    expect(a.packageBefore).toBe("UNSURE");
    expect(decidePackage(a)).toBe("UNSURE");
  });
  it("box in hand needs a majority", () => {
    const a = majorityAnswer([
      { packageBefore: "PRESENT", holdingBox: true, packageAfter: "PRESENT" },
      { packageBefore: "PRESENT", holdingBox: false, packageAfter: "PRESENT" },
      { packageBefore: "PRESENT", holdingBox: false, packageAfter: "PRESENT" },
    ]);
    expect(a.holdingBox).toBe(false);
  });
});
