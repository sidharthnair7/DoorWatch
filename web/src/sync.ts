import type { FrameObservation } from "./analyze";
import type { Verdict } from "./rules";

/** What the API's PUT /api/events/{id} accepts (backend EventSyncRequest). */
export interface EventPayload {
  startedAt: string;
  endedAt: string | null;
  status: "WATCHING" | "FLAGGED" | "CLOUD_REVIEWED" | "ALERTED" | "CLOSED";
  ruleScore: number;
  reasons: string;
  cloudVerdict: "CONFIRMED" | "DOWNGRADED" | null;
  cloudReport: string | null;
  observations: {
    capturedAt: string;
    location: FrameObservation["location"];
    carryingPackage: boolean;
    rangBell: boolean | null;
    triedHandle: boolean;
    lookingInWindow: boolean;
    inferenceSource: FrameObservation["inferenceSource"];
    frameKey: string | null;
  }[];
}

export function toPayload(
  obs: readonly FrameObservation[],
  verdict: Verdict,
  status: EventPayload["status"],
  opts: { ended?: boolean; cloudVerdict?: EventPayload["cloudVerdict"]; cloudReport?: string | null } = {},
): EventPayload {
  const visible = obs.filter((o) => o.personVisible);
  const first = visible[0] ?? obs[0];
  const last = obs[obs.length - 1];
  return {
    startedAt: first.capturedAt,
    endedAt: opts.ended ? last.capturedAt : null,
    status,
    ruleScore: verdict.score,
    reasons: verdict.reasons.join("; "),
    cloudVerdict: opts.cloudVerdict ?? null,
    cloudReport: opts.cloudReport ?? null,
    observations: visible.map((o) => ({
      capturedAt: o.capturedAt,
      location: o.location,
      carryingPackage: o.carryingPackage,
      rangBell: null,
      triedHandle: o.triedHandle,
      lookingInWindow: o.lookingInWindow,
      inferenceSource: o.inferenceSource,
      frameKey: null,
    })),
  };
}

type Send = (id: string, payload: EventPayload) => Promise<void>;

/**
 * Offline queue. Only flagged visits are queued (normal visits never leave the device).
 * The latest payload per event wins, and a failed send stays queued for the next flush.
 * Safe to retry because the API's PUT is idempotent.
 */
export class SyncQueue {
  private pending = new Map<string, EventPayload>();
  private flushing = false;
  private send: Send;

  constructor(send: Send) {
    this.send = send;
  }

  get size(): number {
    return this.pending.size;
  }

  enqueue(id: string, payload: EventPayload): void {
    if (payload.status === "WATCHING") return; // privacy rule, client side too
    this.pending.set(id, payload);
  }

  /** Sends everything queued. Returns how many were sent. Never throws. */
  async flush(): Promise<number> {
    if (this.flushing) return 0;
    this.flushing = true;
    let sent = 0;
    try {
      for (const [id, payload] of [...this.pending]) {
        try {
          await this.send(id, payload);
          if (this.pending.get(id) === payload) this.pending.delete(id); // a newer version queued meanwhile stays
          sent++;
        } catch {
          break; // offline or server down: keep the rest, try again later
        }
      }
    } finally {
      this.flushing = false;
    }
    return sent;
  }
}

/** Real sender: PUT to the Spring Boot API. */
export function httpSender(baseUrl: string): Send {
  return async (id, payload) => {
    const res = await fetch(`${baseUrl}/api/events/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error(`Sync failed: ${res.status}`);
  };
}
