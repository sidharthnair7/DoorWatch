import "./style.css";
import { frameModel } from "./firebase";
import { Camera } from "./camera";
import { analyzeFrame, type FrameObservation } from "./analyze";
import { VisitTracker } from "./visit";
import { Alarm } from "./alarm";
import type { Verdict } from "./rules";

const FRAME_EVERY_MS = 2000;
const COMING_HOME_MS = 2 * 60 * 60 * 1000;

document.querySelector<HTMLDivElement>("#app")!.innerHTML = `
  <h1>Doorwatch</h1>
  <p class="note">Demo: this webcam stands in for a doorbell camera, and the button stands in for the doorbell.</p>
  <div class="controls">
    <button id="dl">Download on-device model</button>
    <button id="watch">Start watching</button>
    <button id="bell">🔔 Doorbell pressed</button>
    <button id="home">Coming home late (2h)</button>
    <button id="silence" hidden>Silence alarm</button>
  </div>
  <div id="status"></div>
  <div id="verdict" class="verdict NORMAL">Not watching</div>
  <div class="row">
    <div id="cam"></div>
    <ol id="log" reversed></ol>
  </div>
`;

const $ = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel)!;
const status = $("#status");
const verdictBox = $("#verdict");
const log = $<HTMLOListElement>("#log");
const silenceBtn = $<HTMLButtonElement>("#silence");

const camera = new Camera();
const tracker = new VisitTracker();
const alarm = new Alarm();
$("#cam").appendChild(camera.element);

$("#dl").addEventListener("click", async () => {
  status.textContent = "Starting download...";
  try {
    await frameModel.initializeDeviceModel((p) => {
      status.textContent = `Downloading on-device model: ${Math.round(p * 100)}%`;
    });
    status.textContent = "On-device model ready.";
  } catch (e) {
    status.textContent = `Download error: ${(e as Error).message}`;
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
    obs.carryingPackage && "package",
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
    const started = performance.now();
    try {
      const obs = await analyzeFrame(camera.grabJpeg());
      if (!obs) {
        addLog("unreadable answer, frame skipped", null);
      } else {
        addLog(describe(obs), obs);
        const u = tracker.add(obs);
        if (u.verdict) showVerdict(u.verdict);
        if (u.newlyFlagged) {
          alarm.start();
          silenceBtn.hidden = false;
          addLog(`🚨 flagged: ${u.verdict!.reasons.join(", ")}`, null);
        }
        if (u.endedVisit) {
          addLog("visit ended", null);
          verdictBox.className = "verdict NORMAL";
          verdictBox.textContent = "Watching: no one at the door";
        }
      }
      status.textContent = "";
    } catch (e) {
      status.textContent = `Frame error: ${(e as Error).message}`;
    }
    const wait = FRAME_EVERY_MS - (performance.now() - started);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  }
}
