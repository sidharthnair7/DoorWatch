import type { FrameObservation } from "./analyze";
import { evaluate, type Verdict } from "./rules";

/** Frames in a row with no one visible before a visit counts as over (3 frames â‰ˆ 6s). */
export const EMPTY_FRAMES_TO_END = 3;

export interface VisitUpdate {
  visitId: string | null;
  verdict: Verdict | null;
  startedVisit: boolean;
  endedVisit: boolean;
  newlyFlagged: boolean; // true only on the frame the visit first becomes FLAGGED (alarm fires once per visit)
}

/**
 * Splits the frame stream into visits and evaluates each frame.
 * Pure state machine: no DOM, no network, so it can be tested.
 */
export class VisitTracker {
  private obs: FrameObservation[] = [];
  private bellPresses: number[] = [];
  private emptyRun = 0;
  private flaggedThisVisit = false;
  private visitId: string | null = null;
  private packageInLastEmptyFrame?: boolean; // what the porch looked like just before someone arrived
  private packageBeforeVisit?: boolean;
  lastFlaggedVisitEnd?: number;
  comingHomeUntil?: number;

  private newId: () => string;

  constructor(newId: () => string = () => crypto.randomUUID()) {
    this.newId = newId;
  }

  pressBell(at = Date.now()): void {
    this.bellPresses.push(at);
  }

  comingHomeFor(ms: number, now = Date.now()): void {
    this.comingHomeUntil = now + ms;
  }

  get currentVisitId(): string | null {
    return this.visitId;
  }

  get observations(): readonly FrameObservation[] {
    return this.obs;
  }

  add(o: FrameObservation): VisitUpdate {
    const inVisit = this.visitId !== null;

    if (!inVisit && !o.personVisible) {
      this.packageInLastEmptyFrame = o.packageAtDoor;
      return { visitId: null, verdict: null, startedVisit: false, endedVisit: false, newlyFlagged: false };
    }

    let startedVisit = false;
    if (!inVisit) {
      this.visitId = this.newId();
      this.obs = [];
      this.bellPresses = this.bellPresses.filter((t) => Date.parse(o.capturedAt) - t < 60_000); // a press just before they appeared counts
      this.flaggedThisVisit = false;
      this.emptyRun = 0;
      this.packageBeforeVisit = this.packageInLastEmptyFrame;
      startedVisit = true;
    }

    this.obs.push(o);
    this.emptyRun = o.personVisible ? 0 : this.emptyRun + 1;
    const endedVisit = this.emptyRun >= EMPTY_FRAMES_TO_END;

    const verdict = evaluate({
      observations: this.obs,
      bellPresses: this.bellPresses,
      comingHomeUntil: this.comingHomeUntil,
      lastFlaggedVisitEnd: this.lastFlaggedVisitEnd,
      ended: endedVisit,
      packageBeforeVisit: this.packageBeforeVisit,
    });

    const newlyFlagged = verdict.flagged && !this.flaggedThisVisit;
    if (verdict.flagged) this.flaggedThisVisit = true;

    const visitId = this.visitId;
    if (endedVisit) {
      if (this.flaggedThisVisit) this.lastFlaggedVisitEnd = Date.parse(o.capturedAt);
      this.visitId = null;
      this.bellPresses = [];
      this.packageInLastEmptyFrame = o.packageAtDoor;
    }
    return { visitId, verdict, startedVisit, endedVisit, newlyFlagged };
  }
}
