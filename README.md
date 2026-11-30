# Doorwatch

Door camera software that watches **what people do**, not what they look like, and only raises the alarm when the behaviour adds up. Every frame goes to Firebase AI Logic in hybrid mode: it prefers Gemini Nano on the device and falls back to the cloud. Person detection and tracking run on the device. Code makes the decision, and a local alarm sounds even with no internet.

Built for the **#BuildHybridAI 2026** hackathon (Firebase AI Logic hybrid inference).

**Live demo:** https://doorwatch-24459.web.app (the web app only). The Spring Boot backend runs locally. When it isn't reachable, flagged visits wait in an offline queue in the browser.

> **On-device status:** Gemini Nano runs on the demo machine (Chrome 158). On Nov 30, 2026 the full 13-clip test ran with Nano ready, so frames were scored on the device (about 3 s each in the log; the test file itself does not record the tag) after a one-time warm-up of about 19 s. Results for both paths are below. The app shows Chrome's own availability answer on screen and tags every frame with where it ran.

---

## The problem

- Toronto Police open data shows **112 home invasions from January to September 2026, against 76 in the same months of 2025** ([TPS Major Crime Indicators](https://services.arcgis.com/S9th0jAJ7bqgIRjw/arcgis/rest/services/Major_Crime_Indicators_Open_Data/FeatureServer/0), our query).
- Most home alarms are noise: **94 to 98% of burglar alarm calls are false** ([US DOJ POP Center guide, 2011](https://popcenter.asu.edu/sites/default/files/problems/PDFs/false_alarms_2nded.pdf)), and **48% of monitored-system owners say they get too many false alarms** ([Parks Associates, 2022](https://www.parksassociates.com/blogs/residential-security-pr/02172022)). People stop trusting alerts they keep getting wrong.
- Toronto Police only dispatch to alarms that are verified by audio, video or more than one zone ([TPS alarm response FAQ](https://www.tps.ca/services/understanding-alarm-response/understanding-alarm-response-frequently-asked-questions/)).

So the goal is fewer, better alerts, each one with proof attached.

## How it works

```mermaid
flowchart LR
    CAM[Camera<br/>webcam or recorded clip] --> DET[MediaPipe person detector<br/>+ pose, on-device]
    DET --> TRK[Tracker<br/>camera-cut reset]
    TRK -->|box around the person<br/>= auto-zoom| AI[Firebase AI Logic<br/>PREFER_ON_DEVICE]
    AI -->|Gemini Nano if available,<br/>else cloud flash-lite| OBS[Behaviour JSON<br/>per frame]
    OBS --> RULES[Rules engine<br/>in the browser]
    TRK -->|someone came and left| PORCH[Before/after porch check<br/>one cloud call per visit]
    PORCH -->|theft decided in code| FLAG
    RULES -->|normal| STAY[Not stored or synced]
    RULES -->|flagged| FLAG{Flagged visit}
    FLAG --> ALARM[Local alarm<br/>works offline]
    FLAG --> PANEL[Alert panel<br/>It's fine / Call 911]
    FLAG --> CLOUD[Cloud second opinion]
    FLAG --> QUEUE[Offline sync queue]
    QUEUE --> API[Spring Boot API]
    API --> PG[(Postgres<br/>events + timeline)]
    API -->|signed links| S3[(S3<br/>flagged visits only)]
```

### 1. On-device detection and tracking

[`pose.ts`](web/src/pose.ts) runs MediaPipe on the device: the EfficientDet-Lite2 object detector finds people, and the pose landmarker draws a stick figure inside each box. [`tracker.ts`](web/src/tracker.ts) is a small ByteTrack-style tracker:

- Confident detections (score 0.5+) start and update tracks. Weak ones (0.2 to 0.5) only keep existing tracks alive.
- A person is shown and numbered ("Person N") after 3 hits in a row. A lost track is held for 1 second.
- A box that barely moves for 2 seconds and is squat (height/width under 1.2) is dropped as background, such as a bush.
- [`scene.ts`](web/src/scene.ts) detects camera cuts in edited clips (mean difference of a 64x36 grey thumbnail above 0.1). A cut resets the tracker, its ids and the porch check.
- Dark frames (brightness under 0.3) are brightened for the detector only.

Each box is labelled with what the AI last saw, and turns red when the visit is flagged or being watched closely. The padded box around the tracked people is what gets sent to the AI, so it sees a close-up. You can also drag a manual zoom box over the door, which wins over the automatic one.

### 2. The model only answers behaviour questions

[`analyze.ts`](web/src/analyze.ts) asks, for each frame: is a person there; are they at the door, the side of the house or away; are they putting a package down, picking one up or carrying one; is a package sitting at the door; is their hand on the handle; are they looking in a window. It is never asked about appearance. The answer is parsed strictly: extra fields are dropped, `"true"` as text is not true, and an unreadable answer skips the frame instead of reading as "no one there".

[`firebase.ts`](web/src/firebase.ts) sets up the frame model with `InferenceMode.PREFER_ON_DEVICE`. It uses Gemini Nano in Chrome when the browser has it, and cloud `gemini-3.5-flash-lite` otherwise. Every frame in the log is tagged on-device or cloud, with its latency. The page also shows Chrome's own availability answer for the on-device model (ready, downloadable, downloading or unavailable).

Frame timing ([`main.ts`](web/src/main.ts)): one frame every 2 s on-device, one every 5 s in the cloud, to stay inside the free tier (15 requests a minute) with room for the second opinion. On a 429 the loop pauses for the retry delay Google sends (30 s if none, capped at 60 s), then continues.

### 3. Code makes the decision, not the model

The rules engine ([`rules.ts`](web/src/rules.ts), every number in [`rulesConfig.ts`](web/src/rulesConfig.ts)) works like a confirmed alarm: **one suspicious sign is a maybe, two different signs is an alarm.**

| Sign | What counts |
|---|---|
| Linger | 30 seconds at the door without a bell press |
| Contact | hand on the door handle, or looking in a window (both count as one sign) |
| Perimeter | going to the side of the house |
| Take | seen picking a package up, or a package that was at the door is gone after they leave |

- Two **different** signs within **5 minutes** flag the visit. The same sign twice counts once.
- A frame-based sign must show up in **2 frames in a row**, so one wrong answer can't trigger it. A pick-up also holds if the next frame shows them carrying it or walking away.
- **Innocent signs raise the bar to 3 signs:** a drop-off (package put down, or one appeared), a bell press, or the family's "coming home late" tap (lasts 2 hours).
- **Backup score** from 0 to 100, flag at 70, "watching closely" at 40. Points: handle +35, side +30, window +25, came back +25, linger +20, night +10, took a package +40, package gone +30, straight in -40, coming home -30, drop-off -20, bell -15.
- **Night** (11pm to 5am) adds points but is never a sign on its own.
- **Came back:** a visit that starts within 30 minutes of a flagged one.
- **Straight in:** only at the door, gone within 10 seconds, no pick-up. Lowers the score.

[`visit.ts`](web/src/visit.ts) splits the frame stream into visits (3 empty frames end a visit) and fires the alarm once per visit.

### 4. Before/after porch check

A single frame can't show which way a box is moving. [`verdict.ts`](web/src/verdict.ts) keeps one frame a second while someone is there. When they leave (3 s with no one in frame, or the clip ends), it asks the cloud **3 times in parallel** with the same labelled frames (BEFORE they arrived, two DURING, AFTER they left) at temperature 0, and takes the **majority answer per question**. One answer can flip between runs (the same clip missed once in testing because one answer said the package was never there), so the theft call never rests on a single reply. No majority means UNSURE. It only runs if the visit came near the door or a package showed up. After this change, the porch theft clip flagged **3 of 3 plays** on the live site with frames on-device (Nov 30, 2026). When the porch check decides a flag, the second opinion isn't asked again, and the alert says the porch check set it off rather than showing a sign count.

- The model answers presence questions only: was a package there BEFORE, is the person holding one DURING, is one there AFTER (PRESENT, ABSENT or UNSURE).
- **Theft vs delivery is decided in code.** Before present and after absent is theft. Before absent and after present is a delivery. Before present, after unsure, box in hand is still theft. Anything else unsure stays unsure, and **unsure is never treated as innocent**: the page says "check the porch".
- No BEFORE frame (someone was already there when watching started) means no call.
- A camera cut resets the check, since frames from two cameras can't be compared.
- A theft decided this way goes straight to the flag flow and **is not re-voted** by the second opinion.

### 5. When a visit is flagged

1. **Local alarm** ([`alarm.ts`](web/src/alarm.ts)): a two-tone siren from the Web Audio API. It needs no network.
2. **Alert panel** ([`alert.ts`](web/src/alert.ts)) with the reasons in plain words and up to 4 frames from the visit. **It's fine** silences the alarm and records the answer. **Call 911** is a `tel:911` link: a person makes the call, the app never does.
3. **Cloud second opinion** ([`review.ts`](web/src/review.ts)): up to 4 frames plus the timeline, behaviour only. It returns CONFIRMED or DOWNGRADED, a one-line summary and a written report. If the cloud is unreachable, the local decision stands and the panel says so.
4. **Offline sync queue** ([`sync.ts`](web/src/sync.ts)): the flagged visit is queued and sent to `PUT /api/events/{id}` every 30 s and when the browser comes back online. The latest version per visit wins, and a failed send stays queued. The queue refuses normal visits.

`review.ts` also has an incident report builder that records the time zone, reasons, timeline and a **SHA-256 hash of each frame**, so anyone can check the frames weren't edited. After a flag, the alert panel offers it as a download; it stays on the device.

### 6. Privacy

- **Behaviour only, never appearance.** No prompt asks what anyone looks like. A masked person is judged on what their hands do at the door (the handle, the lock), not the mask.
- **Normal visits are never stored or synced.** The browser queue drops them, and the server refuses to issue an upload link for a visit that isn't flagged ([`FrameController`](backend/src/main/java/com/doorwatch/frames/FrameController.java)).
- **When Gemini Nano runs, frames stay on the device.** When it isn't available, each frame is scored by the cloud model (Firebase AI Logic's fallback); the app doesn't keep those frames. The porch check also sends 4 frames to the cloud for each visit that came near the door. The detector and tracker never send anything.
- The browser never holds AWS keys. The backend signs S3 links that expire after 10 minutes.
- No audio is recorded. The doorbell is a button.

## What works today

- [x] Webcam or recorded clip through the same pipeline
- [x] Hybrid frame scoring with `PREFER_ON_DEVICE`, an on-device / cloud tag and latency on every frame, and Chrome's availability answer on the page
- [x] Cloud frame spacing (5 s) and 429 back-off using Google's retry delay
- [x] On-device MediaPipe person detector, pose and tracker, with labelled boxes, camera-cut reset and low-light boost
- [x] Auto-zoom on the tracked person, and a manual zoom box
- [x] Rules engine, visit tracking, doorbell and "coming home late" buttons
- [x] Before/after porch check, with theft vs delivery decided in code
- [x] Local alarm that works offline
- [x] Alert panel with frames, "It's fine" and "Call 911"
- [x] Cloud second opinion
- [x] Offline sync queue to the API, and family feedback sent to the API
- [x] Spring Boot API: event sync (safe to retry), timeline, family feedback, the 30-minute return rule
- [x] S3 signed upload and view links, flagged visits only (backend)
- [ ] Browser uploading flagged frames and the incident report to S3 (the API side exists; the page doesn't call it yet)
- [x] SHA-256 incident report produced from the page: a download link on the alert panel after a flag (saved on the device, not uploaded)
- [x] Gemini Nano confirmed running on the demo machine, with a full on-device clip test (Results)
- [x] Measured on 13 labelled clips with an automatic test (see Results)

## Results

**0 false alarms on 5 innocent visits. 7 of 8 suspicious visits noticed (flagged or watched), 2 of 8 fully flagged.**

Measured on Nov 29, 2026 with the automatic clip test (`localhost:5173/?eval`): each clip plays through the real pipeline (the same model calls, rules and porch check, frames in the cloud), with fresh state per clip and the alarm muted. Raw output: [`docs/eval-2026-11-29.json`](docs/eval-2026-11-29.json).

Scoring: a suspicious clip counts as noticed if it ends FLAGGED or WATCHED; an innocent clip counts as a false alarm only if it ends FLAGGED.

| # | Clip | Expected | Result | Why |
|---|---|---|---|---|
| 1 | Real porch theft, single camera (Wikimedia) | suspicious | **FLAGGED** | porch check: package there before, gone after; second opinion confirmed |
| 2 | Real package theft, walks past then returns (Wikimedia) | suspicious | **FLAGGED** | stayed over 30 s without ringing + a package at the door was gone after they left |
| 3 | Real package theft, edited across 2 cameras (Wikimedia) | suspicious | WATCHED | one sign; each camera cut resets the porch check, so no before/after pair |
| 4 | Real mail theft from a driveway mailbox (Wikimedia) | suspicious | WATCHED | one sign; the mailbox is away from the door |
| 5 | Real attempted burglary, 6 s (NYPD) | suspicious | **missed** | too short: no sign reaches its two-frame confirmation at one frame every 5 s |
| 6 | Staged: picking a lock at night (Mixkit) | suspicious | WATCHED | one sign (contact) in 16 s |
| 7 | Staged: peering in a window with a flashlight (Mixkit) | suspicious | WATCHED | one sign in 11 s |
| 8 | Staged: hand reaching through a window (Pexels) | suspicious | WATCHED | one sign in 10 s |
| 9 | Staged: courier delivers a package (Pexels) | innocent | normal | |
| 10 | Staged: visitor rings the doorbell (Pexels) | innocent | normal | |
| 11 | Staged: parcel left at the door (Pexels) | innocent | normal | porch check: DELIVERY |
| 12 | Staged: courier knocks (Pexels) | innocent | normal | |
| 13 | Staged: someone knocks on a door (Pexels) | innocent | normal | |

**What this says, honestly.** The two-signs rule does what it was built for: no innocent visit raised an alarm. The cost is that short clips with a single suspicious action end at WATCHED, not FLAGGED. On a live camera a person who keeps casing the house produces a second sign; these 6 to 16 second clips can't. 13 clips is a small sample, the staged clips were filmed for stock footage rather than as real incidents, and the rules were not tuned to this set after it ran.

### On-device run (Gemini Nano)

Same 13 clips, same code, on Nov 30, 2026 with Gemini Nano ready in Chrome 158, so frames were scored on the device (about 3 s a frame; the porch check and second opinion stay in the cloud on purpose). Raw output: [`docs/eval-2026-11-30-on-device.json`](docs/eval-2026-11-30-on-device.json). The test file has no per-frame tag, so here is the live log from the same machine that morning, with each frame tagged on-device and its latency (2.8 to 3.1 s) before the porch check flagged the theft: [`docs/on-device-run-2026-11-30.png`](docs/on-device-run-2026-11-30.png).

| | Cloud frames (Nov 29) | On-device frames (Nov 30) |
|---|---|---|
| Suspicious visits flagged | 2 of 8 | 2 of 8 |
| Suspicious visits noticed (flagged or watched) | 7 of 8 | 6 of 8 |
| Innocent visits flagged (false alarms) | **0 of 5** | **0 of 5** |
| Innocent visits marked watching | 0 of 5 | 2 of 5 |

On the device the real porch theft was flagged and confirmed again, and the mail theft was flagged (the cloud run only watched it). The package theft where the person walks past and returns dropped to watching, the hand-through-window clip was missed, and two innocent visits were marked "watching" because Nano reported a hand on the handle. The two-signs rule kept every one of those below an alarm. Nano is noisier per frame than the cloud model; the rules are what keep that from becoming false alarms.

### With the learning loop (case memory)

**Flagged suspicious visits went from 2 of 8 to 4 of 8, with 0 of 5 false alarms before and after.**

Doorwatch doesn't train a model. It remembers visits that had at least one warning sign as 9 behaviour numbers (no images), plus the family's answer ("it was fine" or "it was real"). Each new visit is compared with the closest labelled ones, inside fixed limits in code:

- A visit being watched that matches one the family called real becomes a full alarm.
- A score-only alarm that matches 3 or more visits marked fine, and none marked real, becomes a softer alert with no siren. A tried handle, a taken package or two different signs are never softened.
- Every answer is stored, so it shapes the next decision. That is the loop.

**How it was measured:** leave-one-out over the same 13 clips ([`web/src/memory.eval.test.ts`](web/src/memory.eval.test.ts), output in [`docs/memory-eval.json`](docs/memory-eval.json)). Each clip is judged with only the other clips in memory, each labelled by its known truth, which stands in for the family's answer. A clip never sees its own label.

| Clip | Without memory | With memory | Why |
|---|---|---|---|
| Staged: peering in a window at night | WATCHED | **FLAGGED** | closest labelled visit: hand through a window (real) |
| Staged: hand reaching through a window | WATCHED | **FLAGGED** | closest labelled visit: peering in a window (real) |
| All other 11 clips | unchanged | unchanged | no labelled visit close enough, or already flagged |

**Caveats, plainly.** The two gains come from two staged window clips that look alike to the system, so each one taught the other; that is the loop working, but it is a small and favourable case. Nothing was softened, because no innocent clip was stored (none had a warning sign). The real thefts that ended at WATCHED (one across two cameras, one at a mailbox) had no close labelled neighbour. One clip (the porch theft caught by the before/after check after the visit ended) is recorded with its final flagged result. 13 clips is a small sample; the radius (0.35), neighbours (3) and minimum fine count (3) were set before this run and not tuned to it.

## Run it locally

**You need:** Docker, Java 25, Maven, Node 24+, and desktop Chrome. For Gemini Nano, a current Chrome (it ran on 158; 140 did not) with enough GPU memory and 22 GB free disk; `chrome://on-device-internals` shows whether your machine qualifies. Without it, frames run in the cloud.

```bash
# 1. Database (Postgres 17 on localhost:5433)
docker compose up -d

# 2. Backend (http://localhost:8080)
cd backend
mvn spring-boot:run

# 3. Web app (http://localhost:5173)
cd web
npm install
npm run dev
```

The web app calls the API at `VITE_API_URL` (default `http://localhost:8080`). The API allows the origins in `DOORWATCH_CORS_ORIGINS` (default `http://localhost:5173`). To sync from the live demo to a local backend, add `https://doorwatch-24459.web.app` there.

**Firebase:** create a project, add a web app, turn on AI Logic (Gemini Developer API) and App Check (reCAPTCHA Enterprise). Put the web app config in `web/.env.local`:

```
VITE_FB_API_KEY=...
VITE_FB_AUTH_DOMAIN=...
VITE_FB_PROJECT_ID=...
VITE_FB_STORAGE_BUCKET=...
VITE_FB_MESSAGING_SENDER_ID=...
VITE_FB_APP_ID=...
VITE_RECAPTCHA_SITE_KEY=...
```

In development the app prints an App Check debug token in the console; add it under App Check > Manage debug tokens.

**On-device model:** enable `chrome://flags/#prompt-api-for-gemini-nano-multimodal-input`, relaunch Chrome, then click **Download on-device model** in the app. The status line re-checks every 15 s until Chrome says it's ready.

**S3 (optional):** set `DOORWATCH_S3_BUCKET` and `AWS_REGION` (default `ca-central-1`), and make AWS credentials available through a profile or environment variables. Without a bucket, the API says so.

**Deploy the web app:** `cd web && npx vite build && firebase deploy --only hosting` ([`firebase.json`](web/firebase.json) serves `dist/`).

## Tests

**Web: 209 tests in 15 files, all passing** (`cd web && npm test`, Vitest).

| File | Tests | What it covers |
|---|---|---|
| `rules.test.ts` | 48 | agreed cases (burglar at 1am, fake courier, pizza driver, family home late), package theft, the 2-frame rule, the 5-minute window, linger, straight in, came back, edges and invariants |
| `verdict.test.ts` | 21 | before/after recording, 3-vote majority (one flipped or failed answer can't lose a theft), short dropouts, clip ending, theft vs delivery in code, unsure is never innocent, labelled frames in one call |
| `review.test.ts` | 16 | second-opinion prompt (behaviour only), strict parsing, frame picking, cloud down, SHA-256 frame hashes |
| `analyze.test.ts` | 14 | broken JSON, missing fields, `"true"` as text, invented appearance fields dropped |
| `tracker.test.ts` | 13 | confirmation hits, weak detections, flicker, fast walkers, two people, the bush, reset at a cut |
| `pose.test.ts` | 11 | body box, skeleton-to-box matching, auto-zoom box |
| `visit.test.ts` | 10 | visits start and end, alarm once per visit, bell timing, returns, package before the visit |
| `sync.test.ts` | 8 | offline queue, retries, latest version wins, normal visits never queued |
| `scene.test.ts` | 6 | camera-cut detection |
| `alert.test.ts` | 5 | alert wording for agree, downgrade, waiting and offline |
| `adapt.test.ts` | 19 | memory escalate and soften, hard floors (handle, package, two signs never softened), clamped settings |
| `memoryStore.test.ts` | 17 | Firestore store, offline fallback to this browser, labels, Remote Config clamping |
| `memory.test.ts` | 15 | 9-number behaviour signature, distances, nearest neighbours, label expiry |
| `memoryView.test.ts` | 5 | 3D field layout and colours |
| `memory.eval.test.ts` | 1 | leave-one-out memory evaluation on the 13 labelled clips (writes `docs/memory-eval.json`) |

**Backend: 44 tests in 5 classes** (`cd backend && mvn test`, JUnit).

| Class | Tests | What it covers |
|---|---|---|
| `EventServiceIntegrationTest` | 14 | real Postgres 17 via Testcontainers: retries don't duplicate, timeline order, the 30-minute rule, closed stays closed, schema limits |
| `EventControllerTest` | 13 | request validation, problem+json errors that name the failing field |
| `FrameStorageTest` | 8 | runs offline with fake keys; links never contain the secret; only Doorwatch keys can be viewed |
| `FrameControllerTest` | 7 | normal visits get no upload link |
| `ModularityTests` | 2 | Spring Modulith: features only use each other's public API |

CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs on every push to `main` and on pull requests: `mvn verify` for the backend, and type check, tests and build for the web app.

## Project layout

```
backend/   Spring Boot 4.2, Java 25, one package per feature (Spring Modulith)
  event/     visits, their timelines, the 30-minute rule, the cloud-storage check
  frames/    S3 signed links for flagged visits
  common/    CORS, error responses, health
  resources/db/migration/   Flyway schema (Postgres)
web/       Vite + TypeScript, hosted on Firebase Hosting
  src/main.ts                    page, frame loop, flag flow, porch-check wiring
  src/firebase.ts                hybrid models and App Check
  src/analyze.ts                 behaviour questions per frame, strict parsing
  src/rules.ts, rulesConfig.ts   the decision logic and its numbers
  src/visit.ts                   splits the frame stream into visits
  src/verdict.ts                 before/after porch check
  src/review.ts                  cloud second opinion, incident report with SHA-256
  src/alert.ts, alarm.ts         alert panel and local siren
  src/sync.ts                    offline queue to the API
  src/pose.ts, tracker.ts        on-device person detector, pose and tracker
  src/scene.ts                   camera-cut detection
  src/camera.ts                  webcam or clip, frame grab with zoom
docker-compose.yml   local Postgres 17
```

## Demo footage credits

Real home security footage from Wikimedia Commons:

- "Theft@McKean" by Shikha Bhargava, CC BY 3.0
- "Package Theft from home" by DonGar37, CC BY 3.0
- "Front Porch Theft 2012 11 17 101117" by Trevor Fiatal, CC BY 3.0
- "Mail Theft Caught on Camera - Las Vegas" by Brandon Ennis, CC BY 3.0
- "Wanted Queens Attempted Burglary - 7-7-12", NYPD, public domain

Staged stock footage: Mixkit clips 31375 and 31380 (Mixkit Stock Video Free License); Pexels clips 6406035, 8103491, 6406024, 18724033, 6667230 and 6994795 (Pexels License).

The clips are not in this repo. One Wikimedia clip shows a doorbell camera's logo, which is part of the original footage.

## Honest limits

- The demo uses a **webcam or recorded clips in place of a doorbell camera**, and a **button in place of the doorbell**.
- **Offline means a local alarm in the house**, not a text message. Sending an SMS with no internet would need a phone as the camera.
- On the free tier, cloud frames are **5 s apart, so a quick grab can fall between frames**. The porch check is there to catch what the frames miss.
- **Package theft is detected as the person leaves**, not while they reach for it, because the porch check needs the AFTER frame.
- **Multi-camera montage clips reset the porch check at each cut**, so a theft split across two camera angles can be missed.
- When Gemini Nano isn't available, every frame goes to the cloud model. That is a privacy cost as well as a rate limit.
- **Accuracy is measured on only 13 clips** (see Results). That is a small sample; treat the rules as the safety net, not the model.
- Point the camera at your own door. Avoid capturing the sidewalk or a neighbour's property.

## License

[MIT](LICENSE)
