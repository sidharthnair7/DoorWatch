import { DrawingUtils, FilesetResolver, PoseLandmarker } from "@mediapipe/tasks-vision";

const WASM = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.3/wasm";
const MODEL =
  "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task";

/**
 * Stick-figure overlay. Runs MediaPipe's pose model fully on this device (GPU), on every video frame,
 * and draws the skeleton over the camera view. Nothing here leaves the device.
 */
export class PoseOverlay {
  private canvas = document.createElement("canvas");
  private landmarker: PoseLandmarker | null = null;
  private running = false;
  private lastTime = -1;
  private video: HTMLVideoElement;
  /** People seen in the latest frame. */
  people = 0;
  /** Box around everyone the pose model found (fractions of the frame, padded), or null. */
  box: { x: number; y: number; w: number; h: number } | null = null;

  constructor(video: HTMLVideoElement, host: HTMLElement) {
    this.video = video;
    this.canvas.className = "pose";
    host.appendChild(this.canvas);
  }

  async start(): Promise<void> {
    if (!this.landmarker) {
      const files = await FilesetResolver.forVisionTasks(WASM);
      this.landmarker = await PoseLandmarker.createFromOptions(files, {
        baseOptions: { modelAssetPath: MODEL, delegate: "GPU" },
        runningMode: "VIDEO",
        numPoses: 3,
      });
    }
    this.running = true;
    this.canvas.hidden = false;
    requestAnimationFrame(() => this.tick());
  }

  stop(): void {
    this.running = false;
    this.canvas.hidden = true;
    this.people = 0;
    this.box = null;
  }

  get on(): boolean {
    return this.running;
  }

  private tick(): void {
    if (!this.running || !this.landmarker) return;
    const v = this.video;
    if (v.readyState >= 2 && v.videoWidth && v.currentTime !== this.lastTime) {
      this.lastTime = v.currentTime;
      if (this.canvas.width !== v.videoWidth) {
        this.canvas.width = v.videoWidth;
        this.canvas.height = v.videoHeight;
      }
      const ctx = this.canvas.getContext("2d")!;
      const result = this.landmarker.detectForVideo(v, performance.now());
      ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
      const draw = new DrawingUtils(ctx);
      this.people = result.landmarks.length;
      this.box = personBox(result.landmarks);
      for (const lm of result.landmarks) {
        draw.drawConnectors(lm, PoseLandmarker.POSE_CONNECTIONS, { color: "#4fc3ff", lineWidth: 3 });
        draw.drawLandmarks(lm, { color: "#ffd36b", radius: 3 });
      }
      if (this.box) {
        const b = this.box;
        ctx.strokeStyle = "#5dff8f";
        ctx.lineWidth = 3;
        ctx.setLineDash([10, 6]);
        ctx.strokeRect(b.x * this.canvas.width, b.y * this.canvas.height, b.w * this.canvas.width, b.h * this.canvas.height);
        ctx.setLineDash([]);
      }
    }
    requestAnimationFrame(() => this.tick());
  }
}

/** Padding around the person, so hands, the handle and the window next to them stay in the crop. */
const PAD = 0.35;

/**
 * Box around all detected people, padded and clamped to the frame. Exported for tests.
 * Points are fractions of the frame (MediaPipe's normalized landmarks).
 */
export function personBox(people: readonly (readonly { x: number; y: number }[])[], pad = PAD) {
  const pts = people.flat().filter((p) => p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1);
  if (pts.length < 3) return null;
  const minX = Math.min(...pts.map((p) => p.x)), maxX = Math.max(...pts.map((p) => p.x));
  const minY = Math.min(...pts.map((p) => p.y)), maxY = Math.max(...pts.map((p) => p.y));
  const w = maxX - minX, h = maxY - minY;
  const x0 = Math.max(0, minX - w * pad), y0 = Math.max(0, minY - h * pad);
  const x1 = Math.min(1, maxX + w * pad), y1 = Math.min(1, maxY + h * pad);
  // A box that covers almost the whole frame adds nothing, so don't zoom.
  if ((x1 - x0) * (y1 - y0) > 0.8) return null;
  return { x: x0, y: y0, w: Math.max(0.05, x1 - x0), h: Math.max(0.05, y1 - y0) };
}
