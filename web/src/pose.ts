import { DrawingUtils, FilesetResolver, ObjectDetector, PoseLandmarker } from "@mediapipe/tasks-vision";
import { brightness, isCut, THUMB_H, THUMB_W, toGray } from "./scene";
import { LOW_SCORE, Tracker, type Box, type Detection, type TrackView } from "./tracker";

export type { Box } from "./tracker";

const WASM = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.3/wasm";
const MODEL =
  "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task";
const DETECTOR_MODEL =
  "https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite2/float32/latest/efficientdet_lite2.tflite";

/** Dark frames are brightened before detection (only the detector's input, never the shown video). */
export const LOW_LIGHT_BOOST = true;
/** Mean brightness (0..1) below which a frame counts as dark. */
export const LOW_LIGHT_LEVEL = 0.3;
const BOOST_FILTER = "brightness(1.4) contrast(1.1)";

type Pt = { x: number; y: number; visibility?: number };

/** Landmarks the model isn't confident about are ignored, so the box doesn't stretch to guesses. */
const MIN_VISIBILITY = 0.5;

/** Tight box around one person's confident landmarks, or null if too few. */
export function bodyBox(lm: readonly Pt[]): Box | null {
  const pts = lm.filter((p) => (p.visibility ?? 1) >= MIN_VISIBILITY && p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1);
  if (pts.length < 4) return null;
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
  const x = Math.min(...xs), y = Math.min(...ys);
  // Heads stick out above the top landmark (the nose/eyes), so give the top a little room.
  const top = Math.max(0, y - (Math.max(...ys) - y) * 0.12);
  return { x, y: top, w: Math.max(...xs) - x, h: Math.max(...ys) - top };
}

/** A skeleton goes to a box only if at least this much of the skeleton's box lies inside it. */
export const MIN_CONTAIN = 0.6;

/** Fraction of `inner` that lies inside `outer`. */
function contained(inner: Box, outer: Box): number {
  const x0 = Math.max(inner.x, outer.x), y0 = Math.max(inner.y, outer.y);
  const x1 = Math.min(inner.x + inner.w, outer.x + outer.w), y1 = Math.min(inner.y + inner.h, outer.y + outer.h);
  const area = inner.w * inner.h;
  return area > 0 ? (Math.max(0, x1 - x0) * Math.max(0, y1 - y0)) / area : 0;
}

/**
 * Gives each skeleton to the track whose box best contains it (greedy, one skeleton per track).
 * Skeletons that fit no box are dropped: boxes come from the detector, pose is only decoration.
 */
export function attachSkeletons(tracks: readonly { id: number; box: Box }[], poses: readonly Pt[][]): Map<number, Pt[]> {
  const pairs: [number, number, number][] = [];
  poses.forEach((lm, j) => {
    const b = bodyBox(lm);
    if (!b) return;
    tracks.forEach((t, i) => {
      const c = contained(b, t.box);
      if (c >= MIN_CONTAIN) pairs.push([c, i, j]);
    });
  });
  pairs.sort((a, b) => b[0] - a[0]);
  const out = new Map<number, Pt[]>();
  const usedPose = new Set<number>();
  for (const [, i, j] of pairs) {
    if (out.has(tracks[i].id) || usedPose.has(j)) continue;
    out.set(tracks[i].id, poses[j]);
    usedPose.add(j);
  }
  return out;
}

/** Padding around the person, so hands, the handle and the window next to them stay in the crop. */
const PAD = 0.35;

/** Padded box around all tracked people, for the AI's close-up; null when there's no one or it'd be almost the whole frame. */
export function personBox(people: readonly (readonly { x: number; y: number }[])[], pad = PAD): Box | null {
  const pts = people.flat().filter((p) => p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1);
  if (pts.length < 3) return null;
  const minX = Math.min(...pts.map((p) => p.x)), maxX = Math.max(...pts.map((p) => p.x));
  const minY = Math.min(...pts.map((p) => p.y)), maxY = Math.max(...pts.map((p) => p.y));
  const w = maxX - minX, h = maxY - minY;
  const x0 = Math.max(0, minX - w * pad), y0 = Math.max(0, minY - h * pad);
  const x1 = Math.min(1, maxX + w * pad), y1 = Math.min(1, maxY + h * pad);
  if ((x1 - x0) * (y1 - y0) > 0.8) return null;
  return { x: x0, y: y0, w: Math.max(0.05, x1 - x0), h: Math.max(0.05, y1 - y0) };
}

/** What the AI last said, shown as the box label. `alert` turns the box red. */
export interface PoseLabel { text: string; alert: boolean }

/**
 * Person tracking overlay, fully on this device (GPU). MediaPipe's object detector finds people
 * (boxes), a small ByteTrack-style tracker keeps their ids steady, and the pose model adds a skeleton
 * where it can. Camera cuts in edited clips reset the tracker. Nothing here leaves the device.
 */
export class PoseOverlay {
  private canvas = document.createElement("canvas");
  private thumb = document.createElement("canvas");
  private boost = document.createElement("canvas");
  private detector: ObjectDetector | null = null;
  private landmarker: PoseLandmarker | null = null;
  private running = false;
  private lastTime = -1;
  private lastStamp = 0;
  private video: HTMLVideoElement;
  private tracker = new Tracker();
  private shown: TrackView[] = [];
  private skeletons = new Map<number, Pt[]>();
  private prevThumb: Uint8Array | null = null;
  private frames = 0;
  private detectMs = 0;
  /** Set by the page after each AI answer. */
  label: PoseLabel | null = null;
  /** How many camera cuts have been seen; the page watches this to reset its own per-scene state. */
  cuts = 0;

  constructor(video: HTMLVideoElement, host: HTMLElement) {
    this.video = video;
    this.canvas.className = "pose";
    this.thumb.width = THUMB_W;
    this.thumb.height = THUMB_H;
    host.appendChild(this.canvas);
  }

  async start(): Promise<void> {
    if (!this.detector) {
      const files = await FilesetResolver.forVisionTasks(WASM);
      const [detector, landmarker] = await Promise.all([
        createDetector(files),
        // The skeleton is optional: if the pose model fails to load, boxes still work.
        PoseLandmarker.createFromOptions(files, {
          baseOptions: { modelAssetPath: MODEL, delegate: "GPU" },
          runningMode: "VIDEO",
          numPoses: 3,
          minPoseDetectionConfidence: 0.5,
          minPosePresenceConfidence: 0.5,
          minTrackingConfidence: 0.5,
        }).catch((e: unknown) => {
          console.warn("Pose model unavailable, showing boxes only", e);
          return null;
        }),
      ]);
      this.detector = detector;
      this.landmarker = landmarker;
    }
    this.running = true;
    this.canvas.hidden = false;
    requestAnimationFrame(() => this.tick());
  }

  stop(): void {
    this.running = false;
    this.canvas.hidden = true;
    this.tracker.reset();
    this.shown = [];
    this.skeletons.clear();
    this.prevThumb = null;
  }

  get on(): boolean {
    return this.running;
  }

  /** People currently tracked (confirmed, including ones held through a short dropout). */
  get people(): number {
    return this.shown.length;
  }

  /** Padded box around everyone tracked, for the AI's close-up. */
  get box(): Box | null {
    if (!this.shown.length) return null;
    return personBox(this.shown.map((t) => [{ x: t.box.x, y: t.box.y }, { x: t.box.x + t.box.w, y: t.box.y + t.box.h }, { x: t.box.x, y: t.box.y + t.box.h }]));
  }

  private tick(): void {
    if (!this.running || !this.detector) return;
    const v = this.video;
    if (v.readyState >= 2 && v.videoWidth && v.currentTime !== this.lastTime) {
      this.lastTime = v.currentTime;
      if (this.canvas.width !== v.videoWidth || this.canvas.height !== v.videoHeight) {
        this.canvas.width = v.videoWidth;
        this.canvas.height = v.videoHeight;
      }
      this.process(v, this.detector);
    } else if (v.readyState < 2) {
      // No video: let held boxes expire so nothing stays stuck on screen. (Paused keeps them, for explaining a moment.)
      if (this.tracker.expire(performance.now())) {
        this.shown = this.tracker.tracks;
        this.draw();
      }
    }
    requestAnimationFrame(() => this.tick());
  }

  private process(v: HTMLVideoElement, detector: ObjectDetector): void {
    // MediaPipe needs strictly increasing timestamps.
    const now = Math.max(performance.now(), this.lastStamp + 1);
    this.lastStamp = now;

    // Camera cut? Start over and skip this frame's output.
    const tctx = this.thumb.getContext("2d", { willReadFrequently: true })!;
    tctx.drawImage(v, 0, 0, THUMB_W, THUMB_H);
    const gray = toGray(tctx.getImageData(0, 0, THUMB_W, THUMB_H).data);
    const cut = isCut(this.prevThumb, gray);
    this.prevThumb = gray;
    if (cut) {
      this.cuts++;
      this.tracker.reset();
      this.shown = [];
      this.skeletons.clear();
      this.draw();
      return;
    }

    const input = LOW_LIGHT_BOOST && brightness(gray) < LOW_LIGHT_LEVEL ? this.boosted(v) : v;
    const t0 = performance.now();
    const result = detector.detectForVideo(input, now);
    this.timing(performance.now() - t0);

    const W = v.videoWidth, H = v.videoHeight;
    const detections: Detection[] = [];
    for (const d of result.detections) {
      const b = d.boundingBox;
      if (!b) continue;
      const score = Math.max(0, ...d.categories.map((c) => c.score));
      detections.push({ box: { x: b.originX / W, y: b.originY / H, w: b.width / W, h: b.height / H }, score });
    }
    this.tracker.update(detections, now);
    this.shown = this.tracker.tracks;

    const live = this.shown.filter((t) => !t.lost);
    let poses: Pt[][] = [];
    if (this.landmarker && live.length) {
      try {
        poses = this.landmarker.detectForVideo(input, now).landmarks as Pt[][];
      } catch (e) {
        console.warn("Pose failed, showing boxes only", e);
        this.landmarker = null;
      }
    }
    this.skeletons = attachSkeletons(live, poses);
    this.draw();
  }

  /** The frame, brightened, for the detector only. Same size as the video so boxes map 1:1. */
  private boosted(v: HTMLVideoElement): HTMLCanvasElement {
    if (this.boost.width !== v.videoWidth || this.boost.height !== v.videoHeight) {
      this.boost.width = v.videoWidth;
      this.boost.height = v.videoHeight;
    }
    const ctx = this.boost.getContext("2d")!;
    ctx.filter = BOOST_FILTER;
    ctx.drawImage(v, 0, 0);
    ctx.filter = "none";
    return this.boost;
  }

  /** Rolling detector time, logged every 150 frames (console, verbose level). */
  private timing(ms: number): void {
    this.detectMs = this.frames ? this.detectMs * 0.9 + ms * 0.1 : ms;
    if (++this.frames % 150 === 0) console.debug(`person detector: ${this.detectMs.toFixed(1)} ms/frame`);
  }

  private draw(): void {
    const ctx = this.canvas.getContext("2d")!;
    const W = this.canvas.width, H = this.canvas.height;
    ctx.clearRect(0, 0, W, H);
    const drawing = new DrawingUtils(ctx);
    const scale = Math.max(1, W / 640); // keep lines and text readable on big videos
    const colour = this.label?.alert ? "#ff4d4d" : "#5dff8f";

    for (const t of this.shown) {
      const lm = this.skeletons.get(t.id);
      ctx.globalAlpha = t.lost ? 0.5 : 1; // held box fades a bit
      if (lm) {
        drawing.drawConnectors(lm as never, PoseLandmarker.POSE_CONNECTIONS, { color: "rgba(79,195,255,0.8)", lineWidth: 2 * scale });
        drawing.drawLandmarks(lm as never, { color: "#ffd36b", radius: 2 * scale });
      }
      const x = t.box.x * W, y = t.box.y * H, w = t.box.w * W, h = t.box.h * H;
      ctx.strokeStyle = colour;
      ctx.lineWidth = 3 * scale;
      ctx.strokeRect(x, y, w, h);

      const text = `Person ${t.id}${this.label ? " · " + this.label.text : ""}`;
      ctx.font = `600 ${13 * scale}px system-ui, sans-serif`;
      const tw = ctx.measureText(text).width + 10 * scale;
      const th = 20 * scale;
      const ty = y - th < 0 ? y : y - th;
      ctx.fillStyle = colour;
      ctx.fillRect(x - 1.5 * scale, ty, tw, th);
      ctx.fillStyle = "#111";
      ctx.fillText(text, x + 4 * scale, ty + th - 6 * scale);
      ctx.globalAlpha = 1;
    }
  }
}

type Fileset = Awaited<ReturnType<typeof FilesetResolver.forVisionTasks>>;

/** The person detector on the GPU, falling back to the CPU if the GPU delegate won't start. */
async function createDetector(files: Fileset): Promise<ObjectDetector> {
  const options = (delegate: "GPU" | "CPU") => ({
    baseOptions: { modelAssetPath: DETECTOR_MODEL, delegate },
    runningMode: "VIDEO" as const,
    categoryAllowlist: ["person"],
    scoreThreshold: LOW_SCORE,
    maxResults: 5,
  });
  try {
    return await ObjectDetector.createFromOptions(files, options("GPU"));
  } catch (e) {
    console.warn("Person detector: GPU failed, using CPU", e);
    return ObjectDetector.createFromOptions(files, options("CPU"));
  }
}
