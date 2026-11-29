/** Webcam stand-in for the doorbell camera. */
export class Camera {
  private video = document.createElement("video");
  private canvas = document.createElement("canvas");
  private width: number;

  constructor(width = 512) {
    this.width = width;
    this.video.autoplay = true;
    this.video.muted = true;
    this.video.playsInline = true;
  }

  get element(): HTMLVideoElement {
    return this.video;
  }

  async start(): Promise<void> {
    this.video.srcObject = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    await this.video.play();
  }

  /** Plays a recorded clip (e.g. MEVA footage) through the same frame pipeline as the webcam. */
  async startFile(file: File): Promise<void> {
    this.stop();
    this.video.src = URL.createObjectURL(file);
    await this.video.play();
  }

  /** True when a recorded clip has played to the end. */
  get ended(): boolean {
    return this.video.ended;
  }

  stop(): void {
    (this.video.srcObject as MediaStream | null)?.getTracks().forEach((t) => t.stop());
    this.video.srcObject = null;
    if (this.video.src) {
      URL.revokeObjectURL(this.video.src);
      this.video.removeAttribute("src");
      this.video.load();
    }
  }

  /**
   * One frame as base64 JPEG (no data: prefix), scaled to `width` to keep the prompt small.
   * With a box (fractions of the frame), only that area is sent: the close-up a doorbell camera would have.
   */
  grabJpeg(quality = 0.7, box: { x: number; y: number; w: number; h: number } | null = null): string {
    const vw = this.video.videoWidth;
    const vh = this.video.videoHeight;
    const z = box ?? { x: 0, y: 0, w: 1, h: 1 };
    const sx = z.x * vw, sy = z.y * vh, sw = z.w * vw, sh = z.h * vh;
    this.canvas.width = this.width;
    this.canvas.height = Math.max(1, Math.round(sh * (this.width / sw)));
    this.canvas.getContext("2d")!.drawImage(this.video, sx, sy, sw, sh, 0, 0, this.canvas.width, this.canvas.height);
    return this.canvas.toDataURL("image/jpeg", quality).split(",")[1];
  }
}
