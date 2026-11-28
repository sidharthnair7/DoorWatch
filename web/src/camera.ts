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

  stop(): void {
    (this.video.srcObject as MediaStream | null)?.getTracks().forEach((t) => t.stop());
    this.video.srcObject = null;
  }

  /** One frame as base64 JPEG (no data: prefix), scaled down to keep the prompt small. */
  grabJpeg(quality = 0.7): string {
    const scale = this.width / this.video.videoWidth;
    this.canvas.width = this.width;
    this.canvas.height = Math.round(this.video.videoHeight * scale);
    this.canvas.getContext("2d")!.drawImage(this.video, 0, 0, this.canvas.width, this.canvas.height);
    return this.canvas.toDataURL("image/jpeg", quality).split(",")[1];
  }
}
