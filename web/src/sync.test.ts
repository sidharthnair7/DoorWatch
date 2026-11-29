import { describe, expect, it, vi } from "vitest";
import { SyncQueue, toPayload, type EventPayload } from "./sync";
import type { FrameObservation } from "./analyze";
import type { Verdict } from "./rules";

const p = (status: EventPayload["status"], score = 80): EventPayload => ({
  startedAt: "2026-11-28T06:00:00Z", endedAt: null, status, ruleScore: score,
  reasons: "", cloudVerdict: null, cloudReport: null, observations: [],
});

describe("SyncQueue", () => {
  it("never queues a normal visit", () => {
    const q = new SyncQueue(vi.fn());
    q.enqueue("a", p("WATCHING"));
    expect(q.size).toBe(0);
  });

  it("sends queued events and empties the queue", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const q = new SyncQueue(send);
    q.enqueue("a", p("FLAGGED"));
    q.enqueue("b", p("ALERTED"));
    expect(await q.flush()).toBe(2);
    expect(q.size).toBe(0);
  });

  it("keeps only the latest version per event", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const q = new SyncQueue(send);
    q.enqueue("a", p("FLAGGED", 70));
    q.enqueue("a", p("ALERTED", 90));
    await q.flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1].ruleScore).toBe(90);
  });

  it("offline: keeps everything and retries later", async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
    const q = new SyncQueue(send);
    q.enqueue("a", p("FLAGGED"));
    expect(await q.flush()).toBe(0);
    expect(q.size).toBe(1);
    expect(await q.flush()).toBe(1);
    expect(q.size).toBe(0);
  });

  it("flush never throws", async () => {
    const q = new SyncQueue(vi.fn().mockRejectedValue(new Error("down")));
    q.enqueue("a", p("FLAGGED"));
    await expect(q.flush()).resolves.toBe(0);
  });

  it("a newer version queued during a send is not lost", async () => {
    let q!: SyncQueue;
    const send = vi.fn().mockImplementation(async () => { q.enqueue("a", p("ALERTED", 95)); });
    q = new SyncQueue(send);
    q.enqueue("a", p("FLAGGED", 70));
    await q.flush();
    expect(q.size).toBe(1);
  });
});

describe("toPayload", () => {
  const obs = (s: number, visible = true): FrameObservation => ({
    capturedAt: new Date(Date.UTC(2026, 10, 28, 6, 0, s)).toISOString(), personVisible: visible,
    location: "DOOR", carryingPackage: false, packageAction: "NONE", packageAtDoor: false, triedHandle: false, lookingInWindow: false,
    inferenceSource: "ON_DEVICE", latencyMs: 1,
  });
  const verdict = { score: 75, reasons: ["tried the door handle", "at night"] } as Verdict;

  it("starts at the first visible frame and only sends visible frames", () => {
    const out = toPayload([obs(0, false), obs(2), obs(4), obs(6, false)], verdict, "FLAGGED", { ended: true });
    expect(out.startedAt).toBe(obs(2).capturedAt);
    expect(out.endedAt).toBe(obs(6).capturedAt);
    expect(out.observations).toHaveLength(2);
    expect(out.reasons).toBe("tried the door handle; at night");
  });

  it("score stays within the API's 0-100", () => {
    expect(toPayload([obs(0)], verdict, "FLAGGED").ruleScore).toBeLessThanOrEqual(100);
  });
});
