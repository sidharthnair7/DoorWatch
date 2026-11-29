import type { Verdict } from "./rules";
import type { CloudReview } from "./review";

export interface AlertContent {
  title: string;
  why: string;
  secondOpinion: string;
  offline: boolean;
}

/** Plain-language alert text. A person decides what happens next; the app never calls 911 itself. */
export function alertContent(verdict: Verdict, cloud: CloudReview | null, cloudTried: boolean): AlertContent {
  const offline = cloudTried && cloud === null;
  const secondOpinion = cloud
    ? cloud.verdict === "CONFIRMED"
      ? `Second opinion agrees: ${cloud.summary || "this looks like someone checking the house."}`
      : `Second opinion thinks it may be ordinary: ${cloud.summary || "possibly a visitor or delivery."}`
    : offline
      ? "No internet for a second opinion. The alarm is sounding in the house."
      : "Checking with a second opinion...";
  return {
    title: cloud?.verdict === "DOWNGRADED" ? "Someone at the door (probably fine)" : "Someone at the door is acting suspiciously",
    why: verdict.reasons.join(" · "),
    secondOpinion,
    offline,
  };
}

/** Renders the alert panel. "It's fine" and "Call 911" both close the event with the family's answer. */
export function renderAlert(
  host: HTMLElement,
  content: AlertContent,
  framesJpeg: readonly string[],
  actions: { onFine: () => void; onReal: () => void },
): void {
  host.innerHTML = "";
  host.className = `alert ${content.title.includes("probably fine") ? "soft" : "hard"}`;

  const h = document.createElement("h2");
  h.textContent = content.title;
  const why = document.createElement("p");
  why.className = "why";
  why.textContent = content.why;
  const second = document.createElement("p");
  second.className = "second";
  second.textContent = content.secondOpinion;

  const strip = document.createElement("div");
  strip.className = "frames";
  for (const f of framesJpeg.slice(-4)) {
    const img = document.createElement("img");
    img.src = `data:image/jpeg;base64,${f}`;
    img.alt = "Frame from the flagged visit";
    strip.appendChild(img);
  }

  const buttons = document.createElement("div");
  buttons.className = "alert-actions";
  const fine = document.createElement("button");
  fine.textContent = "It's fine";
  fine.onclick = () => { actions.onFine(); host.hidden = true; };
  const call = document.createElement("a");
  call.textContent = "Call 911";
  call.href = "tel:911";
  call.className = "call";
  call.onclick = () => { actions.onReal(); };
  buttons.append(fine, call);

  host.append(h, why, second, strip, buttons);
  host.hidden = false;
}
