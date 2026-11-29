import "./style.css";
import { frameModel, reviewModel } from "./firebase";
import { Camera } from "./camera";
import { analyzeFrame, type FrameObservation } from "./analyze";
import { VisitTracker } from "./visit";
import { Alarm } from "./alarm";
import type { Verdict } from "./rules";
import { reviewVisit, type CloudReview, type ReviewModel } from "./review";
import { alertContent, renderAlert } from "./alert";
import { SyncQueue, httpSender, toPayload, type EventPayload } from "./sync";
import { PoseOverlay } from "./pose";
import { checkPackage, EpisodeRecorder, pickDuring, type Episode } from "./verdict";

const FRAME_EVERY_MS = 2000;
const SYNC_EVERY_MS = 30_000;
/** Free tier allows 15 cloud calls a minute; one frame every 5 s leaves room for the second opinion. */
const CLOUD_FRAME_EVERY_MS = 5000;
let lastRanInCloud = true;

/** If the error is a 429 rate limit, how long Google asked us to wait (ms); otherwise null. */
export function rateLimitDelayMs(message: string): number | null {
  if (!/\b429\b|quota|rate limit/i.test(message)) return null;
  const m = message.match(/retry in ([\d.]+)\s*s/i) ?? message.match(/"retryDelay":"(\d+)s"/);
  const secs = m ? parseFloat(m[1]) : 30;
  return Math.min(60_000, Math.ceil(secs + 1) * 1000);
}
const API_URL = import.meta.env.VITE_API_URL ?? "http://localhost:8080";
const COMING_HOME_MS = 2 * 60 * 60 * 1000;

document.querySelector<HTMLDivElement>("#app")!.innerHTML = `
  <h1>Doorwatch</h1>
  <p class="note">Demo: this webcam stands in for a doorbell camera, and the button stands in for the doorbell.</p>
  <div class="controls">
    <button id="dl">Download on-device model</button>
    <button id="watch">Start watching</button>
    <label class="file">Play a recorded clip <input id="clip" type="file" accept="video/*" /></label>
    <button id="bell">🔔 Doorbell pressed</button>
    <button id="home">Coming home late (2h)</button>
    <button id="pose">Stick figure: loading...</button>
    <button id="silence" hidden>Silence alarm</button>
  </div>
  <div id="model" class="note">On-device model: checking...</div>
  <div id="status"></div>
  <div id="verdict" class="verdict NORMAL">Not watching</div>
  <div id="alert" hidden></div>
  <div id="sync" class="note"></div>
  <div class="row">
    <div>
      <div id="cam"><div id="zoombox" hidden></div></div>
      <p class="note">Zoom box: drag over the door so only that area is checked, like a doorbell's close-up. <button id="clearzoom">Whole frame</button></p>
    </div>
    <ol id="log" reversed></ol>
  </div>
`;

const $ = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel)!;
const status = $("#status");
const verdictBox = $("#verdict");
const log = $<HTMLOListElement>("#log");
const silenceBtn = $<HTMLButtonElement>("#silence");

// 768 px frames: small details like a hand on a box survive, still well under the model's image limit.
const camera = new Camera(768);
const tracker = new VisitTracker();
const alarm = new Alarm();
const alertHost = $("#alert");
const syncLine = $("#sync");
const queue = new SyncQueue(httpSender(API_URL));

// Zoom box: drag on the video to pick the area that gets checked.
const cam = $("#cam");

// Stick-figure (pose) overlay, on-device.
const pose = new PoseOverlay(camera.element, cam);
const poseBtn = $<HTMLButtonElement>("#pose");
poseBtn.addEventListener("click", async () => {
  if (pose.on) {
    pose.stop();
    poseBtn.textContent = "Stick figure: off";
    return;
  }
  poseBtn.textContent = "Stick figure: loading...";
  try {
    await pose.start();
    poseBtn.textContent = "Stick figure: on (on-device)";
  } catch (e) {
    poseBtn.textContent = "Stick figure: off";
    status.textContent = `Stick figure error: ${(e as Error).message}`;
  }
});
// Tracking is on by default; the button turns it off.
poseBtn.click();
const zoomBox = $("#zoombox");
let dragStart: { x: number; y: number } | null = null;
let manualZoom: { x: number; y: number; w: number; h: number } | null = null;
const frac = (e: PointerEvent) => {
  const r = camera.element.getBoundingClientRect();
  return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) };
};
function drawZoom(z: { x: number; y: number; w: number; h: number }) {
  zoomBox.hidden = false;
  Object.assign(zoomBox.style, { left: `${z.x * 100}%`, top: `${z.y * 100}%`, width: `${z.w * 100}%`, height: `${z.h * 100}%` });
}
cam.addEventListener("pointerdown", (e) => {
  dragStart = frac(e);
  cam.setPointerCapture(e.pointerId);
});
cam.addEventListener("pointermove", (e) => {
  if (!dragStart) return;
  const p = frac(e);
  drawZoom({ x: Math.min(dragStart.x, p.x), y: Math.min(dragStart.y, p.y), w: Math.abs(p.x - dragStart.x), h: Math.abs(p.y - dragStart.y) });
});
cam.addEventListener("pointerup", (e) => {
  if (!dragStart) return;
  const p = frac(e);
  const z = { x: Math.min(dragStart.x, p.x), y: Math.min(dragStart.y, p.y), w: Math.abs(p.x - dragStart.x), h: Math.abs(p.y - dragStart.y) };
  dragStart = null;
  if (z.w < 0.03 || z.h < 0.03) return; // a click, not a drag
  manualZoom = z;
  drawZoom(z);
  addLog("zoom box set: only that area is checked now", null);
});
$("#clearzoom").addEventListener("click", () => {
  manualZoom = null;
  zoomBox.hidden = true;
  addLog("zoom box cleared: whole frame", null);
});

/** Frames of the current visit, kept only in memory; they leave the device only if the visit is flagged. */
let visitFrames: string[] = [];
/** The flagged visit we're handling, so later frames and the family's answer update the same event. */
let flagged: { id: string; verdict: Verdict; cloud: CloudReview | null; status: EventPayload["status"] } | null = null;

async function syncNow() {
  const sent = await queue.flush();
  syncLine.textContent = queue.size
    ? `${queue.size} flagged visit(s) waiting to sync (offline or server not running); kept on this device.`
    : sent ? "Flagged visit synced to the server." : "";
}
setInterval(syncNow, SYNC_EVERY_MS);
addEventListener("online", syncNow);

function queueFlagged(ended = false) {
  if (!flagged || tracker.observations.length === 0) return;
  queue.enqueue(flagged.id, toPayload(tracker.observations, flagged.verdict, flagged.status, {
    ended,
    cloudVerdict: flagged.cloud?.verdict ?? null,
    cloudReport: flagged.cloud?.report ?? null,
  }));
  syncNow();
}

async function sendFeedback(id: string, feedback: "FINE" | "REAL") {
  try {
    await fetch(`${API_URL}/api/events/${id}/feedback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ feedback }),
    });
  } catch {
    // Offline: the alarm and the decision already happened in the house; nothing else depends on this.
  }
}

function showAlert(verdict: Verdict, cloud: CloudReview | null, cloudTried: boolean) {
  if (!flagged) return;
  const id = flagged.id;
  renderAlert(alertHost, alertContent(verdict, cloud, cloudTried), visitFrames, {
    onFine: () => {
      alarm.stop();
      silenceBtn.hidden = true;
      addLog("family: it's fine", null);
      sendFeedback(id, "FINE");
    },
    onReal: () => {
      addLog("family: real, calling 911", null);
      sendFeedback(id, "REAL");
    },
  });
}

/** On a new flag: alarm first (works offline), then the cloud's second opinion, then sync. */
async function onFlag(id: string, verdict: Verdict) {
  alarm.start();
  silenceBtn.hidden = false;
  addLog(`🚨 flagged: ${verdict.reasons.join(", ")}`, null);
  flagged = { id, verdict, cloud: null, status: "FLAGGED" };
  showAlert(verdict, null, false);
  queueFlagged();

  const started = performance.now();
  const cloud = await reviewVisit(reviewModel as unknown as ReviewModel, verdict, tracker.observations, visitFrames);
  if (!flagged || flagged.id !== id) return;
  flagged.cloud = cloud;
  flagged.status = cloud ? "ALERTED" : "FLAGGED";
  addLog(cloud ? `second opinion (cloud, ${Math.round(performance.now() - started)} ms): ${cloud.verdict}` : "second opinion unavailable (offline?), alarm stands", null);
  showAlert(verdict, cloud, true);
  queueFlagged();
}

// ---- Before/after package check: one frame a second, one cloud call when someone leaves ----
const recorder = new EpisodeRecorder();
const SNAP_EVERY_MS = 1000;

/** Only spend a cloud call if this visit came near the door or a package showed up in the cues. */
function visitTouchedDoor(from: number, to: number): boolean {
  return tracker.observations.some((o) => {
    const t = Date.parse(o.capturedAt);
    return t >= from - 5000 && t <= to && (o.location === "DOOR" || o.packageAction !== "NONE" || o.packageAtDoor);
  });
}

async function onEpisode(e: Episode) {
  if (!e.before) {
    addLog("package check skipped: someone was already there when watching started", null);
    return;
  }
  if (!visitTouchedDoor(e.startedAt, e.endedAt)) return;
  addLog("📦 checking the porch before vs after the visit (cloud)...", null);
  let r = await checkPackage(reviewModel as unknown as ReviewModel, e);
  if (!r) {
    // Most likely the free-tier limit; wait once and retry.
    await new Promise((res) => setTimeout(res, 20_000));
    r = await checkPackage(reviewModel as unknown as ReviewModel, e);
  }
  if (!r) {
    addLog("package check unavailable (offline or busy)", null);
    return;
  }
  const { answer, outcome } = r;
  addLog(`📦 porch check: before ${answer.packageBefore.toLowerCase()}, after ${answer.packageAfter.toLowerCase()}${answer.holdingBox ? ", box in hand" : ""} → ${outcome}`, null);
  if (outcome === "THEFT") {
    const reasons = ["a package that was at the door was gone after they left (before/after check)"];
    const v: Verdict = { level: "FLAGGED", flagged: true, flaggedBy: "SIGNS", score: 90, signs: [], signsNeeded: 2, innocent: [], reasons };
    visitFrames = [e.before.jpeg, ...pickDuring(e.during).map((s) => s.jpeg), e.after.jpeg];
    showVerdict(v);
    pose.label = { text: "took a package", alert: true };
    onFlag(crypto.randomUUID(), v);
  } else if (outcome === "UNSURE") {
    verdictBox.className = "verdict WATCHING";
    verdictBox.innerHTML = `<b>👀 Check the porch</b> · the before/after check couldn't tell if a package left with them`;
  }
}

let seenCuts = 0;
setInterval(() => {
  if (!watching || !camera.element.videoWidth || camera.element.paused) return;
  // A camera cut means a different view of the porch, so before/after from different cameras can't be compared.
  if (pose.cuts !== seenCuts) {
    seenCuts = pose.cuts;
    recorder.reset();
    addLog("camera view changed: tracking and the porch check restart", null);
  }
  const present = pose.on ? pose.people > 0 : (tracker.observations.at(-1)?.personVisible ?? false);
  const episode = recorder.push({ jpeg: camera.grabJpeg(0.7, null), t: Date.now() }, present);
  if (episode) onEpisode(episode);
}, SNAP_EVERY_MS);
$("#cam").appendChild(camera.element);

const modelStatus = $("#model");

/** Shows Chrome's own answer for the on-device model, so a judge can see why frames run in the cloud. */
async function showModelAvailability() {
  const lm = (globalThis as any).LanguageModel;
  if (!lm) {
    modelStatus.textContent = "On-device model: not available in this browser, so every frame runs in the cloud.";
    return;
  }
  try {
    const a = await lm.availability({ expectedInputs: [{ type: "image" }], expectedOutputs: [{ type: "text", languages: ["en"] }] });
    const words: Record<string, string> = {
      available: "ready, frames run on this device",
      downloadable: "not downloaded yet (click Download), frames run in the cloud meanwhile",
      downloading: "Chrome is still downloading it, frames run in the cloud meanwhile",
      unavailable: "this device can't run it, so every frame runs in the cloud",
    };
    modelStatus.textContent = `On-device model: ${words[a] ?? a}`;
  } catch (e) {
    modelStatus.textContent = `On-device model: check failed (${(e as Error).message})`;
  }
}
showModelAvailability();
// Chrome can sit at "100%" while it finishes installing in the background, so keep re-checking.
setInterval(() => {
  if (!modelStatus.textContent?.includes("ready")) showModelAvailability();
}, 15000);

$("#dl").addEventListener("click", async () => {
  modelStatus.textContent = "On-device model: starting download...";
  try {
    await frameModel.initializeDeviceModel((p) => {
      modelStatus.textContent = `On-device model: downloading ${Math.round(p * 100)}%`;
    });
    await showModelAvailability();
  } catch (e) {
    modelStatus.textContent = `On-device model: download error (${(e as Error).message})`;
  }
});

$("#bell").addEventListener("click", () => {
  tracker.pressBell();
  addLog("🔔 doorbell pressed", null);
});

$("#home").addEventListener("click", () => {
  tracker.comingHomeFor(COMING_HOME_MS);
  addLog("family: coming home late (next 2 hours)", null);
});

silenceBtn.addEventListener("click", () => {
  alarm.stop();
  silenceBtn.hidden = true;
});

let watching = false;
const watchBtn = $<HTMLButtonElement>("#watch");
watchBtn.addEventListener("click", async () => {
  alarm.unlock(); // browsers only allow sound after a click
  if (watching) {
    watching = false;
    camera.stop();
    watchBtn.textContent = "Start watching";
    verdictBox.textContent = "Not watching";
    verdictBox.className = "verdict NORMAL";
    return;
  }
  await camera.start();
  watching = true;
  watchBtn.textContent = "Stop watching";
  verdictBox.textContent = "Watching: no one at the door";
  loop();
});

$<HTMLInputElement>("#clip").addEventListener("change", async (e) => {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  alarm.unlock(); // the file picker click counts as a user gesture
  recorder.reset();
  await camera.startFile(file);
  addLog(`▶ playing recorded clip: ${file.name}`, null);
  if (!watching) {
    watching = true;
    watchBtn.textContent = "Stop watching";
    verdictBox.textContent = "Watching: no one at the door";
    loop();
  }
});

function addLog(text: string, obs: FrameObservation | null) {
  const li = document.createElement("li");
  const time = new Date(obs ? obs.capturedAt : Date.now()).toLocaleTimeString();
  li.innerHTML = `<b>${time}</b> ${text}`;
  if (obs) {
    const where = obs.inferenceSource === "ON_DEVICE" ? "on-device" : "cloud";
    li.innerHTML += ` <span class="src ${obs.inferenceSource}">${where} ${obs.latencyMs} ms</span>`;
  }
  log.prepend(li);
  while (log.children.length > 40) log.lastChild!.remove();
}

function describe(obs: FrameObservation): string {
  if (!obs.personVisible) return "no one";
  const flags = [
    obs.packageAction !== "NONE" && obs.packageAction.toLowerCase().replace("_", " ") + " package",
    obs.packageAtDoor && "package at door",
    obs.triedHandle && "hand on handle",
    obs.lookingInWindow && "looking in window",
  ].filter(Boolean).join(", ");
  return `person at ${obs.location}${flags ? " (" + flags + ")" : ""}`;
}

function showVerdict(v: Verdict) {
  const label = v.level === "FLAGGED" ? "🚨 FLAGGED" : v.level === "WATCHING" ? "👀 Watching closely" : "✅ Normal";
  const signs = `${v.signs.length}/${v.signsNeeded} signs`;
  verdictBox.className = `verdict ${v.level}`;
  verdictBox.innerHTML = `<b>${label}</b> · score ${v.score} · ${signs}` +
    (v.reasons.length ? `<div class="reasons">${v.reasons.join(" · ")}</div>` : "");
}

/** One frame at a time: the next frame waits until the last answer is back, so calls never pile up. */
async function loop() {
  while (watching) {
    if (camera.ended) {
      addLog("■ clip finished", null);
      watching = false;
      camera.stop();
      watchBtn.textContent = "Start watching";
      break;
    }
    const started = performance.now();
    try {
      // Your zoom box wins; otherwise the stick figure's box around the person; otherwise the whole frame.
      const box = manualZoom ?? (pose.on ? pose.box : null);
      const jpeg = camera.grabJpeg(0.7, box);
      const obs = await analyzeFrame(jpeg);
      const zoomTag = manualZoom ? " · your zoom box" : box ? " · auto-zoomed on person" : "";
      if (!obs) {
        addLog("unreadable answer, frame skipped", null);
      } else {
        addLog(describe(obs) + zoomTag, obs);
        const u = tracker.add(obs);
        if (u.startedVisit) visitFrames = [];
        if (u.visitId && obs.personVisible) visitFrames.push(jpeg);
        if (u.verdict) showVerdict(u.verdict);
        // Label the tracked person with what the AI just saw; red once the visit is flagged or watched closely.
        pose.label = obs.personVisible
          ? { text: describe(obs).replace(/^person /, ""), alert: !!u.verdict && u.verdict.level !== "NORMAL" }
          : null;
        if (u.newlyFlagged && u.visitId) onFlag(u.visitId, u.verdict!);
        if (u.endedVisit) {
          if (flagged && flagged.id === u.visitId) {
            queueFlagged(true);
            flagged = null;
          }
          visitFrames = [];
          addLog("visit ended", null);
          verdictBox.className = "verdict NORMAL";
          verdictBox.textContent = "Watching: no one at the door";
        }
      }
      status.textContent = "";
      lastRanInCloud = obs?.inferenceSource !== "ON_DEVICE";
    } catch (e) {
      const msg = (e as Error).message;
      const backoff = rateLimitDelayMs(msg);
      if (backoff !== null) {
        status.textContent = `Cloud is busy (free-tier limit). Pausing ${Math.round(backoff / 1000)} s, then continuing.`;
        await new Promise((r) => setTimeout(r, backoff));
        continue;
      }
      status.textContent = `Frame error: ${msg}`;
    }
    // On-device frames are free and fast; cloud frames are spaced out to stay inside the free tier.
    const every = lastRanInCloud ? CLOUD_FRAME_EVERY_MS : FRAME_EVERY_MS;
    const wait = every - (performance.now() - started);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  }
}
