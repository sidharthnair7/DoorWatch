/**
 * Small ByteTrack-style multi-person tracker. Pure (no DOM), so it's unit-tested.
 *
 * - Constant-velocity prediction per track (alpha-beta filter on the box centre; size is smoothed).
 * - Greedy IoU matching in two passes: confident detections first, then weak ones only to keep
 *   existing tracks alive (a weak detection never starts a track).
 * - A track is CONFIRMED (shown, counted, given an id) after CONFIRM_HITS consecutive hits.
 * - Lost tracks are held for LOST_MS, then removed.
 * - A box that barely moves for STATIC_MS and is squat (h/w < STATIC_ASPECT) is rejected: it keeps
 *   absorbing its detections (so it doesn't restart) but is never shown. That's the bush.
 * - Ids count from 1 per scene: call reset() at a camera cut.
 *
 * Boxes are in normalised frame coordinates (0..1).
 */

export interface Box { x: number; y: number; w: number; h: number }
export interface Detection { box: Box; score: number }

/** Detections at or above this start and update tracks. */
export const HIGH_SCORE = 0.5;
/** Detections between this and HIGH_SCORE only keep existing tracks alive. */
export const LOW_SCORE = 0.2;
/** Minimum overlap for a detection to belong to a track. */
export const MATCH_IOU = 0.25;
/** Consecutive hits before a track is shown. */
export const CONFIRM_HITS = 3;
/** How long a lost track is held (drawn faded) before it's removed. */
export const LOST_MS = 1000;
/** A box this still for this long ... */
export const STATIC_MS = 2000;
/** ... and squatter than this (height / width) is rejected as background. */
export const STATIC_ASPECT = 1.2;
/** "Barely moves": centre within this fraction of the box size, and size within this ratio. */
const STATIC_MOVE = 0.15;

/** Filter gains: how much of the measurement residual goes into position and velocity. */
const ALPHA = 0.6;
const BETA = 0.15;
const SIZE_ALPHA = 0.4;
/** Never extrapolate further than this, so a long dropout doesn't fling the box away. */
const MAX_PREDICT_MS = 400;

export interface TrackView {
  /** "Person N" number; 0 while the track is still tentative. */
  id: number;
  box: Box;
  /** Not matched on the latest update (drawn faded). */
  lost: boolean;
  lastSeen: number;
}

interface TrackState {
  id: number;
  cx: number; cy: number; w: number; h: number;
  vx: number; vy: number; // per ms
  hits: number;
  confirmed: boolean;
  rejected: boolean;
  lastSeen: number;
  lastUpdate: number;
  matched: boolean;
  /** Where the box was when it last moved, for the static check. */
  anchor: Box;
  anchorSince: number;
}

export function iou(a: Box, b: Box): number {
  const x0 = Math.max(a.x, b.x), y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w), y1 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

const boxOf = (t: { cx: number; cy: number; w: number; h: number }): Box => ({ x: t.cx - t.w / 2, y: t.cy - t.h / 2, w: t.w, h: t.h });

function predicted(t: TrackState, now: number): Box {
  const dt = Math.min(MAX_PREDICT_MS, Math.max(0, now - t.lastUpdate));
  return boxOf({ cx: t.cx + t.vx * dt, cy: t.cy + t.vy * dt, w: t.w, h: t.h });
}

function moved(a: Box, b: Box): boolean {
  const size = Math.max(a.w, a.h, 1e-6);
  const dc = Math.hypot(a.x + a.w / 2 - (b.x + b.w / 2), a.y + a.h / 2 - (b.y + b.h / 2));
  const ds = Math.max(a.w / b.w, b.w / a.w, a.h / b.h, b.h / a.h);
  return dc > STATIC_MOVE * size || ds > 1 + STATIC_MOVE;
}

/** Greedy matching: highest IoU pair first. Returns [trackIndex, detIndex] pairs. */
function greedy(tracks: Box[], dets: Box[]): [number, number][] {
  const pairs: [number, number, number][] = [];
  tracks.forEach((t, i) => dets.forEach((d, j) => {
    const v = iou(t, d);
    if (v >= MATCH_IOU) pairs.push([v, i, j]);
  }));
  pairs.sort((a, b) => b[0] - a[0]);
  const usedT = new Set<number>(), usedD = new Set<number>();
  const out: [number, number][] = [];
  for (const [, i, j] of pairs) {
    if (usedT.has(i) || usedD.has(j)) continue;
    usedT.add(i); usedD.add(j);
    out.push([i, j]);
  }
  return out;
}

export class Tracker {
  private list: TrackState[] = [];
  private nextId = 1;

  /** New scene: forget everyone, ids start again at 1. */
  reset(): void {
    this.list = [];
    this.nextId = 1;
  }

  /** Feed one frame's detections (any score; below LOW_SCORE is ignored). */
  update(detections: readonly Detection[], now: number): void {
    const high = detections.filter((d) => d.score >= HIGH_SCORE);
    const low = detections.filter((d) => d.score >= LOW_SCORE && d.score < HIGH_SCORE);
    for (const t of this.list) t.matched = false;

    // Pass 1: confident detections against every track.
    const preds = this.list.map((t) => predicted(t, now));
    const freeHigh = new Set(high.map((_, j) => j));
    for (const [i, j] of greedy(preds, high.map((d) => d.box))) {
      this.apply(this.list[i], high[j].box, now);
      freeHigh.delete(j);
    }

    // Pass 2: weak detections only against tracks still unmatched.
    const rest = this.list.filter((t) => !t.matched);
    const restPreds = rest.map((t) => predicted(t, now));
    for (const [i, j] of greedy(restPreds, low.map((d) => d.box))) this.apply(rest[i], low[j].box, now);

    // Unmatched: tentative tracks die at once, others are held for LOST_MS.
    this.list = this.list.filter((t) => t.matched || (t.confirmed && now - t.lastSeen <= LOST_MS));
    for (const t of this.list) if (!t.matched) t.hits = 0;

    // Leftover confident detections start tentative tracks.
    for (const j of freeHigh) {
      const b = high[j].box;
      this.list.push({
        id: 0, cx: b.x + b.w / 2, cy: b.y + b.h / 2, w: b.w, h: b.h, vx: 0, vy: 0,
        hits: 1, confirmed: false, rejected: false, lastSeen: now, lastUpdate: now, matched: true,
        anchor: b, anchorSince: now,
      });
    }
    for (const t of this.list) this.promote(t);
  }

  /** Drop held tracks whose time is up, without a new frame (e.g. the video stopped). */
  expire(now: number): boolean {
    const before = this.list.length;
    this.list = this.list.filter((t) => now - t.lastSeen <= LOST_MS);
    return this.list.length !== before;
  }

  /** Confirmed, not rejected tracks: the people to show and count. */
  get tracks(): TrackView[] {
    return this.list
      .filter((t) => t.confirmed && !t.rejected)
      .map((t) => ({ id: t.id, box: boxOf(t), lost: !t.matched, lastSeen: t.lastSeen }));
  }

  private apply(t: TrackState, b: Box, now: number): void {
    const dt = Math.min(MAX_PREDICT_MS, Math.max(1, now - t.lastUpdate));
    const pcx = t.cx + t.vx * dt, pcy = t.cy + t.vy * dt;
    const mcx = b.x + b.w / 2, mcy = b.y + b.h / 2;
    const rx = mcx - pcx, ry = mcy - pcy;
    t.cx = pcx + ALPHA * rx;
    t.cy = pcy + ALPHA * ry;
    t.vx += (BETA * rx) / dt;
    t.vy += (BETA * ry) / dt;
    t.w += (b.w - t.w) * SIZE_ALPHA;
    t.h += (b.h - t.h) * SIZE_ALPHA;
    t.lastSeen = t.lastUpdate = now;
    t.matched = true;
    t.hits++;
    if (moved(t.anchor, b)) {
      t.anchor = b;
      t.anchorSince = now;
    } else if (!t.rejected && now - t.anchorSince > STATIC_MS && t.h / t.w < STATIC_ASPECT) {
      t.rejected = true;
    }
  }

  private promote(t: TrackState): void {
    if (!t.confirmed && t.hits >= CONFIRM_HITS) {
      t.confirmed = true;
      if (!t.rejected) t.id = this.nextId++;
    }
  }
}
