import "./style.css";
import { frameModel, reviewModel } from "./firebase";
import { Camera } from "./camera";
import { analyzeFrame, type FrameObservation } from "./analyze";
import { VisitTracker } from "./visit";
import { Alarm } from "./alarm";
import type { Verdict } from "./rules";
import { buildIncidentReport, reviewVisit, type CloudReview, type ReviewModel } from "./review";
import { alertContent, renderAlert } from "./alert";
import { SyncQueue, httpSender, toPayload, type EventPayload } from "./sync";
import { PoseOverlay } from "./pose";
import { MemoryStore } from "./memoryStore";
import { MemoryView } from "./memoryView";
import sampleCases from "./__fixtures__/eval-cases.json";
import { adapt } from "./adapt";
import { describeCase, isNightAt, signature, toCase, toEvalCase, type Case, type EvalCase } from "./memory";
import { checkPackage, EpisodeRecorder, pickDuring, type Episode } from "./verdict";

/** Automatic clip test: open the page with ?eval to run every labelled clip and print a results table. */
const EVAL = new URLSearchParams(location.search).has("eval");
const evalState = { flagged: false, watched: false, reasons: [] as string[], second: "", porch: "" };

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
// The Spring Boot backend runs locally; the hosted demo has none, so it never tries to reach this machine's ports.
const API_URL: string | null = import.meta.env.VITE_API_URL ?? (["localhost", "127.0.0.1"].includes(location.hostname) ? "http://localhost:8080" : null);
const COMING_HOME_MS = 2 * 60 * 60 * 1000;

document.querySelector<HTMLDivElement>("#app")!.innerHTML = `
  <header class="bar">
    <a class="mark" href="/">Doorwatch</a>
    <span id="model" class="chip">On-device model: checking</span>
    <span id="sync" class="chip"></span>
    <nav><a href="https://github.com/sidharthnair7/DoorWatch#results">Results</a><a href="https://github.com/sidharthnair7/DoorWatch">Source</a></nav>
  </header>
  <div id="alert" hidden></div>
  <main class="room">
    <section class="feed">
      <div class="frame"><div id="cam"><div id="zoombox" hidden></div></div><p class="frame-empty"><span>Press <b>Play the porch theft clip</b> to see it flag a real theft, or use your webcam.</span></p></div>
      <div class="tools">
        <div class="group"><button id="sample" class="primary">Play the porch theft clip</button><button id="watch">Use my webcam</button><label class="button file">Play my own clip<input id="clip" type="file" accept="video/*" /></label></div>
      </div>
      <div class="tools quiet">
        <div class="group"><button id="bell">Doorbell rang</button><button id="home">Coming home late</button></div>
        <div class="group"><button id="pose">Person tracking: loading</button><button id="clearzoom">Whole frame</button><button id="dl">Download on-device model</button></div>
      </div>
      <p class="hint">Drag across the picture to check only the door area. Your webcam or a clip stands in for a doorbell camera, and the doorbell button stands in for a real bell.</p>
    </section>
    <aside class="side">
      <div id="verdict" class="verdict NORMAL">Not watching</div>
      <button id="silence" class="alarm-btn" hidden>Silence alarm</button>
      <div id="status"></div>
      <h2>What it saw</h2>
      <ol id="log" reversed></ol>
    </aside>
  </main>
  <section class="memory" id="memory-section" hidden>
    <div class="memory-head"><h2>What it remembers</h2><p id="memory-note" class="hint"></p></div>
    <div id="memory"></div>
    <div id="memory-pick" class="memory-pick" hidden></div>
  </section>
`;

const $ = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel)!;
const status = $("#status");
const verdictBox = $("#verdict");
const log = $<HTMLOListElement>("#log");
const silenceBtn = $<HTMLButtonElement>("#silence");

// 768 px frames: small details like a hand on a box survive, still well under the model's image limit.
const camera = new Camera(768);
let tracker = new VisitTracker();
const alarm = new Alarm();
const alertHost = $("#alert");
const syncLine = $("#sync");
const queue = new SyncQueue(httpSender(API_URL ?? ""));

// Zoom box: drag on the video to pick the area that gets checked.
const cam = $("#cam");

// Stick-figure (pose) overlay, on-device.
const pose = new PoseOverlay(camera.element, cam);
const poseBtn = $<HTMLButtonElement>("#pose");
poseBtn.addEventListener("click", async () => {
  if (pose.on) {
    pose.stop();
    poseBtn.textContent = "Person tracking: off";
    return;
  }
  poseBtn.textContent = "Person tracking: loading";
  try {
    await pose.start();
    poseBtn.textContent = "Person tracking: on";
  } catch (e) {
    poseBtn.textContent = "Person tracking: off";
    status.textContent = `Person tracking error: ${(e as Error).message}`;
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
  if (!API_URL) return; // hosted demo: no backend, flagged visits stay on this device
  const sent = await queue.flush();
  syncLine.textContent = queue.size
    ? `${queue.size} flagged visit(s) waiting to sync (offline or server not running); kept on this device.`
    : sent ? "Flagged visit synced to the server." : "";
}
setInterval(syncNow, SYNC_EVERY_MS);
addEventListener("online", syncNow);

function queueFlagged(ended = false) {
  if (!API_URL || !flagged || tracker.observations.length === 0) return;
  queue.enqueue(flagged.id, toPayload(tracker.observations, flagged.verdict, flagged.status, {
    ended,
    cloudVerdict: flagged.cloud?.verdict ?? null,
    cloudReport: flagged.cloud?.report ?? null,
  }));
  syncNow();
}

async function sendFeedback(id: string, feedback: "FINE" | "REAL") {
  if (!API_URL) return;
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
      memory.label(id, "FINE").catch(() => {});
    },
    onReal: () => {
      addLog("family: real, calling 911", null);
      sendFeedback(id, "REAL");
      memory.label(id, "REAL").catch(() => {});
    },
  });
}

/** On a new flag: alarm first (works offline), then the cloud's second opinion, then sync. */
async function onFlag(id: string, verdict: Verdict, decided?: CloudReview, quiet = false) {
  if (!EVAL && !quiet) alarm.start(); // the test run stays quiet; a memory-softened flag chimes instead of the siren
  if (quiet) addLog("Softer alert: like visits you marked fine before (no siren)", null);
  evalState.flagged = true;
  evalState.reasons = verdict.reasons;
  silenceBtn.hidden = false;
  addLog(`Flagged: ${verdict.reasons.join(", ")}`, null);
  flagged = { id, verdict, cloud: null, status: "FLAGGED" };
  showAlert(verdict, null, false);
  queueFlagged();

  const started = performance.now();
  // A flag the code already decided from cloud evidence (the before/after porch check) isn't re-voted:
  // the model proposed the facts, the code decided, and a looser second prompt can't overrule that.
  const cloud = decided ?? await reviewVisit(reviewModel as unknown as ReviewModel, verdict, tracker.observations, visitFrames);
  if (!flagged || flagged.id !== id) return;
  flagged.cloud = cloud;
  flagged.status = cloud ? "ALERTED" : "FLAGGED";
  evalState.second = cloud?.verdict ?? "unavailable";
  addLog(decided ? `second opinion: not re-asked, the cloud porch check already decided this (${decided.verdict})`
    : cloud ? `second opinion (cloud, ${Math.round(performance.now() - started)} ms): ${cloud.verdict}` : "second opinion unavailable (offline?), alarm stands", null);
  showAlert(verdict, cloud, true);
  queueFlagged();
  // Incident report: times, reasons, the second opinion, and a SHA-256 fingerprint of every frame,
  // so anyone can later check the frames weren't edited. Saved on this device; nothing is uploaded.
  const report = await buildIncidentReport(id, verdict, tracker.observations, visitFrames, cloud);
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }));
  link.download = `doorwatch-incident-${id.slice(0, 8)}.json`;
  link.textContent = `Download incident report (${report.frames.length} frames, SHA-256 fingerprinted)`;
  link.className = "report-link";
  alertHost.querySelector(".alert-actions")?.appendChild(link);
  addLog(`incident report ready: ${report.frames.length} frame fingerprints`, null);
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

/** Runs the porch check and counts it as pending, so the test run waits for it before scoring a clip. */
let pendingPorchChecks = 0;
function trackEpisode(e: Episode) {
  pendingPorchChecks++;
  onEpisode(e).finally(() => pendingPorchChecks--);
}

async function onEpisode(e: Episode) {
  if (!e.before) {
    addLog("package check skipped: someone was already there when watching started", null);
    return;
  }
  if (!visitTouchedDoor(e.startedAt, e.endedAt)) return;
  addLog("Checking the porch before and after the visit (cloud, 3 votes)", null);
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
  evalState.porch = outcome;
  if (outcome === "THEFT" || outcome === "DELIVERY") lastPorch = outcome;
  addLog(`Porch check (${r.votes.length}-vote majority): before ${answer.packageBefore.toLowerCase()}, after ${answer.packageAfter.toLowerCase()}${answer.holdingBox ? ", box in hand" : ""} → ${outcome}`, null);
  if (outcome === "THEFT") {
    const reasons = ["a package that was at the door was gone after they left (before/after check)"];
    const v: Verdict = { level: "FLAGGED", flagged: true, flaggedBy: "SIGNS", score: 90, signs: [], signsNeeded: 2, innocent: [], reasons };
    visitFrames = [e.before.jpeg, ...pickDuring(e.during).map((s) => s.jpeg), e.after.jpeg];
    showVerdict(v);
    pose.label = { text: "took a package", alert: true };
    const summary = `Before/after check: a package was on the porch before the visit and gone after${answer.holdingBox ? "; the person was holding a box" : ""}.`;
    onFlag(crypto.randomUUID(), v, { verdict: "CONFIRMED", summary, report: summary });
  } else if (outcome === "UNSURE") {
    verdictBox.className = "verdict WATCHING";
    document.body.dataset.state = "watch";
    verdictBox.innerHTML = `<b>Check the porch</b><div class="reasons">The before and after check couldn't tell if a package left with them.</div>`;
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
  if (episode) trackEpisode(episode);
}, SNAP_EVERY_MS);
$("#cam").appendChild(camera.element);
// The frame shows a hint until there's a picture, then the live video.
const frameEl = document.querySelector<HTMLDivElement>(".frame")!;
camera.element.addEventListener("playing", () => frameEl.classList.add("live"));
camera.element.addEventListener("emptied", () => { frameEl.classList.remove("live"); document.body.dataset.state = "idle"; });

const modelStatus = $("#model");

/** Shows Chrome's own answer for the on-device model, so a judge can see why frames run in the cloud. */
async function showModelAvailability() {
  const lm = (globalThis as any).LanguageModel;
  if (!lm) {
    modelStatus.textContent = "Cloud mode: Gemini Nano isn't available in this browser";
    return;
  }
  try {
    const a = await lm.availability({ expectedInputs: [{ type: "image" }], expectedOutputs: [{ type: "text", languages: ["en"] }] });
    const words: Record<string, string> = {
      available: "On-device mode: Gemini Nano is ready, frames run on this device",
      downloadable: "Cloud mode: Gemini Nano can be downloaded (Download on-device model)",
      downloading: "Cloud mode: Chrome is downloading Gemini Nano",
      unavailable: "Cloud mode: Gemini Nano isn't available on this device",
    };
    modelStatus.textContent = words[a] ?? `On-device model: ${a}`;
    if (a === "available") warmUp();
  } catch (e) {
    modelStatus.textContent = `On-device model: check failed (${(e as Error).message})`;
  }
}
/** The first on-device call loads Gemini Nano into memory (about 19 s on the test PC); do it once up front so frames don't wait. */
let warmed = false;
function warmUp() {
  if (warmed) return;
  warmed = true;
  frameModel.generateContent("Reply with the word ok.").catch(() => { warmed = false; });
}
showModelAvailability();
// Chrome can sit at "100%" while it finishes installing in the background, so keep re-checking.
setInterval(() => {
  if (!modelStatus.textContent?.includes("is ready")) showModelAvailability();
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
  addLog("Doorbell rang", null);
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
    watchBtn.textContent = "Use my webcam";
    verdictBox.textContent = "Not watching";
    verdictBox.className = "verdict NORMAL";
    document.body.dataset.state = "idle";
    return;
  }
  await camera.start();
  watching = true;
  watchBtn.textContent = "Stop watching";
  verdictBox.textContent = "All clear. No one at the door.";
  loop();
});

async function playClip(file: File) {
  alarm.unlock(); // the click counts as a user gesture
  recorder.reset();
  await camera.startFile(file);
  addLog(`Playing clip: ${file.name}`, null);
  if (!watching) {
    watching = true;
    watchBtn.textContent = "Stop watching";
    verdictBox.textContent = "All clear. No one at the door.";
    loop();
  }
}

$<HTMLInputElement>("#clip").addEventListener("change", async (e) => {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (file) await playClip(file);
});

// One click for judges: a real porch theft (Trevor Fiatal, CC BY 3.0), served with the site.
const sampleBtn = $<HTMLButtonElement>("#sample");
sampleBtn.addEventListener("click", async () => {
  sampleBtn.disabled = true;
  sampleBtn.textContent = "Loading clip...";
  try {
    const res = await fetch("/media/porch-theft.webm");
    if (!res.ok) throw new Error(`clip not found (${res.status})`);
    await playClip(new File([await res.blob()], "porch-theft.webm", { type: "video/webm" }));
  } catch (e) {
    status.textContent = `Couldn't load the sample clip: ${(e as Error).message}`;
  } finally {
    sampleBtn.disabled = false;
    sampleBtn.textContent = "Play the porch theft clip";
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
  if (v.level === "WATCHING") evalState.watched = true;
  // The motion-light rule: the whole room changes with the verdict (see tokens.css).
  document.body.dataset.state = v.level === "FLAGGED" ? "alarm" : v.level === "WATCHING" ? "watch" : "present";
  const label = v.level === "FLAGGED" ? "Alarm" : v.level === "WATCHING" ? "Watching closely" : "Someone at the door";
  const need = Math.max(v.signsNeeded, v.signs.length);
  const pips = Array.from({ length: need }, (_, i) => `<i class="${i < v.signs.length ? "on" : ""}"></i>`).join("");
  verdictBox.className = `verdict ${v.level}`;
  // A porch-check alarm has no behaviour signs behind it, so "0 of 2 signs" would read as a contradiction.
  const byPorch = v.level === "FLAGGED" && v.signs.length === 0;
  const signsLine = byPorch ? `<div class="signs"><span>Set off by the before/after porch check, not by signs</span></div>`
    : `<div class="signs" title="${v.signs.length} of ${v.signsNeeded} signs needed">${pips}<span>${v.signs.length} of ${v.signsNeeded} signs, score ${v.score}</span></div>`;
  verdictBox.innerHTML = `<b>${label}</b>${signsLine}` +
    (v.reasons.length ? `<ul class="reasons">${v.reasons.map((r) => `<li>${r}</li>`).join("")}</ul>` : "");
}

/** One frame at a time: the next frame waits until the last answer is back, so calls never pile up. */
// ---- Memory: the learning loop's store and its 3D view ----
const memory = new MemoryStore();
let memView: MemoryView | null = null;
let lastSig: number[] = [];
let lastVerdict: Verdict | null = null;
let lastPorch: "THEFT" | "DELIVERY" | null = null;
let lastChange: string | null = null;
let visitQuiet = false;
const escalated = new Set<string>();

function visitStart(_id: string): number {
  const first = tracker.observations.find((o) => o.personVisible);
  return first ? Date.parse(first.capturedAt) : Date.now();
}
function visitSignature(v: Verdict): number[] {
  const rangBell = v.innocent.some((i) => /bell/i.test(i));
  return signature(tracker.observations, v, { rangBell, night: isNightAt(visitStart("")), porch: lastPorch });
}
function rememberVisit(id: string, v: Verdict, startedAt: number) {
  if (EVAL) return; // the clip test never writes to live memory
  const c = toCase(id, visitSignature(v), v, { startedAt, porch: lastPorch });
  memory.put(c).then(() => addLog("Remembered this visit (9 behaviour numbers, no images)", null)).catch(() => {});
  lastPorch = null;
}

const SAMPLE_CASES: Case[] = (sampleCases as EvalCase[]).map((e) => ({
  id: e.file.replace(/\.(webm|mp4)$/, ""),
  sig: e.sig,
  level: e.verdict.level,
  flaggedBy: e.verdict.flaggedBy ?? null,
  score: e.verdict.score ?? 0,
  signs: e.verdict.signs ?? [],
  label: e.truth === "SUSPICIOUS" ? "REAL" : "FINE",
  startedAt: Date.parse("2026-11-29T20:44:00Z"),
  source: "test",
}));
const memorySection = $("#memory-section");
const memoryNote = $("#memory-note");
const memoryPick = $("#memory-pick");
function showPick(c: Case | null) {
  if (!c) { memoryPick.hidden = true; return; }
  const when = new Date(c.startedAt).toLocaleString();
  const label = c.label === "REAL" ? "You said it was real." : c.label === "FINE" ? "You said it was fine." : "Not labelled yet.";
  memoryPick.hidden = false;
  memoryPick.innerHTML = `<p><b>${when}</b>: ${describeCase(c).join(", ") || "one warning sign"}. ${label}</p>`;
  if (c.source === "live") {
    for (const [text, l] of [["It was fine", "FINE"], ["It was real", "REAL"]] as const) {
      const b = document.createElement("button");
      b.textContent = text;
      b.onclick = () => memory.label(c.id, l).then(() => showPick(memory.get(c.id) ?? null));
      memoryPick.appendChild(b);
    }
  }
}
memory.init().then(() => {
  memorySection.hidden = false;
  memView = new MemoryView($("#memory"));
  memView.onSelect = showPick;
  const liveNote = memory.mode === "firestore"
    ? "Each disc is a past visit with at least one warning sign, saved to Firestore for this browser as 9 behaviour numbers. Click one to label it. Labelled visits shape the next decision, inside fixed limits."
    : `Each disc is a past visit with at least one warning sign, kept in this browser only (${memory.fallbackReason ?? "Firestore unavailable"}). Click one to label it.`;
  // A new visitor has no visits yet: show the 13 labelled test clips (ringed) so the field isn't empty.
  const sampleNote = "Nothing remembered in this browser yet, so this shows the 13 labelled test clips (ringed): red were real, green were fine. Your own visits replace them as they come in.";
  const refresh = () => {
    const live = memory.all();
    memView?.setCases(live.length ? live : SAMPLE_CASES);
    memoryNote.textContent = live.length ? liveNote : sampleNote;
  };
  refresh();
  memory.onChange(refresh);
}).catch(() => {});

async function loop() {
  while (watching) {
    if (camera.ended) {
      addLog("Clip finished", null);
      // The last frame is still on screen: close any visit so the porch check runs on short clips too.
      const present = pose.on ? pose.people > 0 : (tracker.observations.at(-1)?.personVisible ?? false);
      const episode = recorder.finish({ jpeg: camera.grabJpeg(0.7, null), t: Date.now() }, present);
      if (episode) trackEpisode(episode);
      watching = false;
      camera.stop();
      watchBtn.textContent = "Use my webcam";
      break;
    }
    const started = performance.now();
    try {
      // Your zoom box wins; otherwise the stick figure's box around the person; otherwise the whole frame.
      const box = manualZoom ?? (pose.on ? pose.box : null);
      const jpeg = camera.grabJpeg(0.7, box);
      const obs = await analyzeFrame(jpeg);
      const zoomTag = manualZoom ? ", your zoom box" : box ? ", auto-zoomed on person" : "";
      if (!obs) {
        addLog("unreadable answer, frame skipped", null);
      } else {
        addLog(describe(obs) + zoomTag, obs);
        const u = tracker.add(obs);
        if (u.startedVisit) visitFrames = [];
        if (u.visitId && obs.personVisible) visitFrames.push(jpeg);
        let verdictNow = u.verdict;
        if (verdictNow && u.visitId) {
          // The learning loop: compare this visit with the closest ones the family has labelled.
          const sig = visitSignature(verdictNow);
          const mem = EVAL ? [] : memory.all(); // the clip test measures the rules alone; memory is measured offline
          const a = adapt(verdictNow, sig, mem, memory.cfg, Date.now());
          if (a.change && a.note && a.change !== lastChange) addLog(`Memory: ${a.note}`, null);
          lastChange = a.change;
          verdictNow = a.verdict;
          visitQuiet = a.quiet;
          lastSig = sig;
          lastVerdict = verdictNow;
          memView?.highlight(u.visitId, a.neighbours.map((c) => c.id));
          if (a.change === "ESCALATED" && !escalated.has(u.visitId) && !u.newlyFlagged && !flagged) {
            escalated.add(u.visitId);
            onFlag(u.visitId, verdictNow);
          }
        }
        if (verdictNow) showVerdict(verdictNow);
        // Label the tracked person with what the AI just saw; red once the visit is flagged or watched closely.
        pose.label = obs.personVisible
          ? { text: describe(obs).replace(/^person /, ""), alert: !!u.verdict && u.verdict.level !== "NORMAL" }
          : null;
        if (u.newlyFlagged && u.visitId) onFlag(u.visitId, verdictNow ?? u.verdict!, undefined, visitQuiet);
        if (u.endedVisit) {
          if (flagged && flagged.id === u.visitId) {
            queueFlagged(true);
            flagged = null;
          }
          if (u.visitId && lastVerdict && lastVerdict.level !== "NORMAL") rememberVisit(u.visitId, lastVerdict, visitStart(u.visitId));
          visitFrames = [];
          lastChange = null;
          addLog("visit ended", null);
          verdictBox.className = "verdict NORMAL";
    document.body.dataset.state = "idle";
          verdictBox.textContent = "All clear. No one at the door.";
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

// ---- Automatic clip test (?eval) ----
type Truth = "SUSPICIOUS" | "INNOCENT";
interface TestClip { file: string; truth: Truth; note: string }
const TEST_CLIPS: TestClip[] = [
  { file: "wm-front-porch-theft-2012.webm", truth: "SUSPICIOUS", note: "real porch theft, single camera" },
  { file: "wm-package-theft-from-home.webm", truth: "SUSPICIOUS", note: "real package theft, walks past then returns" },
  { file: "wm-theft-mckean.webm", truth: "SUSPICIOUS", note: "real package theft, edited across 2 cameras" },
  { file: "wm-mail-theft-las-vegas.webm", truth: "SUSPICIOUS", note: "real mail theft from a driveway mailbox" },
  { file: "wm-nypd-queens-attempted-burglary.webm", truth: "SUSPICIOUS", note: "real attempted burglary, 6 s" },
  { file: "mixkit-31380-lock-picking-night.mp4", truth: "SUSPICIOUS", note: "staged: picking a lock at night" },
  { file: "mixkit-31375-window-peek-night.mp4", truth: "SUSPICIOUS", note: "staged: peering in a window with a flashlight" },
  { file: "pexels-18724033-hand-through-window.mp4", truth: "SUSPICIOUS", note: "staged: hand reaching through a window" },
  { file: "pexels-6406035-delivery-at-door.mp4", truth: "INNOCENT", note: "staged: courier delivers a package" },
  { file: "pexels-8103491-rings-doorbell.mp4", truth: "INNOCENT", note: "staged: visitor rings the doorbell" },
  { file: "pexels-6667230-parcel-at-door.mp4", truth: "INNOCENT", note: "staged: parcel left at the door" },
  { file: "pexels-6994795-delivery-knock.mp4", truth: "INNOCENT", note: "staged: courier knocks" },
  { file: "pexels-6406024-gloved-hand-door-lock.mp4", truth: "INNOCENT", note: "staged: someone knocks on a door" },
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function runEval() {
  const panel = document.createElement("div");
  panel.className = "eval";
  panel.innerHTML = `<h2>Automatic clip test</h2><p class="note">Each clip plays through the real pipeline (same model calls, rules and porch check). Alarm muted.</p><table><thead><tr><th>#</th><th>Clip</th><th>Truth</th><th>Result</th><th>Porch check</th><th>Second opinion</th><th>Why</th></tr></thead><tbody></tbody></table><p id="evalsum"></p>`;
  document.querySelector("#app")!.prepend(panel);
  const body = panel.querySelector("tbody")!;
  const rows: Record<string, string>[] = [];
  const evalCases: EvalCase[] = [];

  for (const [i, c] of TEST_CLIPS.entries()) {
    const res = await fetch(`/local-clips/${c.file}`);
    if (!res.ok) { rows.push({ clip: c.file, truth: c.truth, result: "MISSING FILE" }); continue; }
    const file = new File([await res.blob()], c.file, { type: c.file.endsWith(".webm") ? "video/webm" : "video/mp4" });
    // Fresh state per clip, so one clip can't influence the next ("came back" etc.).
    tracker = new VisitTracker();
    recorder.reset();
    flagged = null;
    alertHost.hidden = true;
    lastVerdict = null; lastSig = []; lastPorch = null;
    Object.assign(evalState, { flagged: false, watched: false, reasons: [], second: "", porch: "" });
    const input = $<HTMLInputElement>("#clip");
    const dt = new DataTransfer();
    dt.items.add(file);
    input.files = dt.files;
    input.dispatchEvent(new Event("change"));
    await sleep(1500);
    while (watching) await sleep(500);                         // clip plays to the end
    for (let w = 0; (pendingPorchChecks > 0 || (evalState.flagged && !evalState.second)) && w < 90; w++) await sleep(1000); // porch check + second opinion
    const result = evalState.flagged ? "FLAGGED" : evalState.watched ? "WATCHED" : "NORMAL";
    const correct = c.truth === "SUSPICIOUS" ? result !== "NORMAL" : result !== "FLAGGED";
    evalCases.push(toEvalCase(c.file, c.truth, lastVerdict ? lastSig : new Array(9).fill(0), lastVerdict ?? ({ level: "NORMAL", flagged: false, flaggedBy: null, score: 0, signs: [], signsNeeded: 2, innocent: [], reasons: [] } as Verdict)));
    const row = { n: String(i + 1), clip: c.file, note: c.note, truth: c.truth, result, porch: evalState.porch || "-", second: evalState.second || "-", why: evalState.reasons.join("; "), correct: correct ? "yes" : "no" };
    rows.push(row);
    const tr = document.createElement("tr");
    tr.className = correct ? "ok" : "bad";
    tr.innerHTML = `<td>${row.n}</td><td>${c.file}<br><small>${c.note}</small></td><td>${c.truth}</td><td>${result}</td><td>${row.porch}</td><td>${row.second}</td><td>${row.why || "-"}</td>`;
    body.appendChild(tr);
    await sleep(6000); // let the free-tier rate limit breathe between clips
  }

  const sus = rows.filter((r) => r.truth === "SUSPICIOUS");
  const inn = rows.filter((r) => r.truth === "INNOCENT");
  const caught = sus.filter((r) => r.result === "FLAGGED").length;
  const noticed = sus.filter((r) => r.result !== "NORMAL").length;
  const falseAlarms = inn.filter((r) => r.result === "FLAGGED").length;
  const summary = `Suspicious: ${caught}/${sus.length} flagged, ${noticed}/${sus.length} flagged or watched. Innocent: ${falseAlarms}/${inn.length} false alarms.`;
  panel.querySelector("#evalsum")!.textContent = summary;
  console.log("DOORWATCH_EVAL", JSON.stringify({ summary, rows }));
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify({ when: new Date().toISOString(), summary, rows, evalCases }, null, 2)], { type: "application/json" }));
  a.download = "doorwatch-eval.json";
  a.textContent = "Download results (JSON)";
  panel.appendChild(a);
}
if (EVAL) setTimeout(runEval, 4000); // give the on-device models a moment to load
