/** Local alarm in the house. Needs no network, so it still works offline. */
export class Alarm {
  private ctx: AudioContext | null = null;
  private osc: OscillatorNode | null = null;
  private timer: number | null = null;

  get ringing(): boolean {
    return this.osc !== null;
  }

  /** Two-tone siren. Call from a click first so the browser allows audio. */
  start(): void {
    if (this.osc) return;
    this.ctx ??= new AudioContext();
    const gain = this.ctx.createGain();
    gain.gain.value = 0.25;
    gain.connect(this.ctx.destination);
    this.osc = this.ctx.createOscillator();
    this.osc.type = "square";
    this.osc.connect(gain);
    this.osc.start();
    let high = false;
    const flip = () => {
      if (!this.osc || !this.ctx) return;
      high = !high;
      this.osc.frequency.setValueAtTime(high ? 960 : 640, this.ctx.currentTime);
    };
    flip();
    this.timer = window.setInterval(flip, 450);
  }

  stop(): void {
    if (this.timer !== null) window.clearInterval(this.timer);
    this.timer = null;
    this.osc?.stop();
    this.osc?.disconnect();
    this.osc = null;
  }

  /** Browsers block audio until the user interacts; call this on the first click. */
  unlock(): void {
    this.ctx ??= new AudioContext();
    void this.ctx.resume();
  }
}
