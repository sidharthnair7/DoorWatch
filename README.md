# Doorwatch

Door camera software that watches **what people do**, not what they look like, and only raises the alarm when the behaviour adds up. It runs Gemini Nano **on the device**, so it keeps working when the internet is down and normal visits never leave the house. The cloud is only used for a second opinion on visits that already look wrong.

Built for the BuildHybridAI hackathon (Firebase AI Logic hybrid inference).

> **Status:** in active development for the Nov 30, 2026 deadline. See [What works today](#what-works-today) for exactly what is built.

---

## The problem

- Toronto Police open data shows **112 home invasions from January to September 2026, against 76 in the same months of 2025** ([TPS Major Crime Indicators](https://services.arcgis.com/S9th0jAJ7bqgIRjw/arcgis/rest/services/Major_Crime_Indicators_Open_Data/FeatureServer/0), our query).
- Most home alarms are noise: **94 to 98% of burglar alarm calls are false** ([US DOJ POP Center guide, 2011](https://popcenter.asu.edu/sites/default/files/problems/PDFs/false_alarms_2nded.pdf)), and **48% of monitored-system owners say they get too many false alarms** ([Parks Associates, 2022](https://www.parksassociates.com/blogs/residential-security-pr/02172022)). People stop trusting alerts they keep getting wrong.
- Toronto Police only dispatch to alarms that are verified by audio, video or more than one zone ([TPS alarm response FAQ](https://www.tps.ca/services/understanding-alarm-response/understanding-alarm-response-frequently-asked-questions/)).

So the goal is fewer, better alerts, each one with proof attached.

## How it works

```mermaid
flowchart LR
    CAM[Door camera<br/>webcam in the demo] -->|frame every 2s| NANO[Gemini Nano<br/>on-device]
    NANO -->|behaviour as JSON| RULES[Rules engine<br/>in the browser]
    RULES -->|normal| STAY[Stays on the device]
    RULES -->|flagged| ALARM[Local alarm<br/>works offline]
    RULES -->|flagged| CLOUD[Gemini in the cloud<br/>second opinion]
    RULES -->|flagged| API[Spring Boot API]
    API --> PG[(Postgres<br/>events + timeline)]
    API -->|signed links| S3[(S3<br/>flagged frames only)]
```

**1. The model only answers behaviour questions.** For each frame, Gemini Nano returns JSON: is a person there, are they at the door, the side of the house or leaving, are they putting a package down, picking one up or carrying one, is a package sitting at the door, is their hand on the handle, are they looking in a window. It is never asked about appearance, and any extra fields it invents are dropped.

**2. Code makes the decision, not the model.** The rules engine ([`web/src/rules.ts`](web/src/rules.ts), every number in [`rulesConfig.ts`](web/src/rulesConfig.ts)) works like a confirmed alarm: **one suspicious sign is a maybe, two different signs is an alarm.**

| Sign | What counts |
|---|---|
| Lingering | 30 seconds at the door without ringing the bell |
| Contact | hand on the door handle, or looking in a window |
| Perimeter | going to the side of the house |
| Taking a package | seen picking a package up (+40), or a package that was at the door is gone after they leave (+30) |

- Two **different** signs within **5 minutes** flags the visit. The same sign twice counts once.
- A sign only counts if it shows up in **2 frames in a row**, so one wrong answer from the model can't trigger anything.
- **Innocent signs raise the bar to 3**: a package being put down (a drop-off), a doorbell press, or the family tapping "coming home late". A courier who waits at the side door isn't flagged. A "courier" who also tries the handle and looks in windows still is.
- Night adds points but is never a sign on its own. Being out at 1am is not an action.
- A points score (0 to 100, flag at 70) is a backup.
- A visit within 30 minutes of a flagged one counts as a return.

**3. Hybrid split.** On-device inference watches every frame because it is fast, private and works offline. The cloud model only sees visits the rules already flagged, and gives a second opinion plus a written incident report. If the device model isn't available yet, Firebase AI Logic falls back to the cloud automatically, and the UI shows which one answered each frame.

**4. Privacy by design.**
- Normal visits never leave the device. The server refuses to issue an upload link for a visit that isn't flagged ([`FrameController`](backend/src/main/java/com/doorwatch/frames/FrameController.java)).
- The browser never holds AWS keys. It uploads through signed links that expire after 10 minutes.
- No audio is recorded. The doorbell is a button.
- Stored frames are meant to expire (7 days for frames, 90 for incident reports) through S3 lifecycle rules.

## What works today

- [x] Webcam capture and hybrid scoring, with an on-device / cloud tag and latency on every frame
- [x] Rules engine, visit tracking, local siren that works offline, doorbell and "coming home late" buttons
- [x] Spring Boot API: event sync (safe to retry), timeline, family feedback, the 30-minute return rule
- [x] S3 signed upload and view links, flagged visits only
- [ ] Browser syncing events to the API and uploading flagged frames
- [ ] Cloud second opinion and incident report
- [ ] Family alert with the frames, "It's fine" and "Call 911" buttons
- [ ] Measured accuracy on a labelled clip set

## Run it locally

**You need:** Docker, Java 25, Maven, Node 24+, and desktop Chrome 139+ with more than 4 GB of GPU memory and 22 GB free disk for Gemini Nano.

```bash
# 1. Database
docker compose up -d

# 2. Backend (http://localhost:8080)
cd backend
mvn spring-boot:run

# 3. Web app (http://localhost:5173)
cd web
npm install
npm run dev
```

**Firebase:** create a project, add a web app, turn on AI Logic (Gemini Developer API) and App Check (reCAPTCHA Enterprise / Fraud Defense). Put the web app config in `web/.env.local`:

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

**On-device model:** enable `chrome://flags/#prompt-api-for-gemini-nano-multimodal-input`, relaunch Chrome, then click **Download on-device model** in the app and leave the tab open until it says ready.

**S3 (optional):** set `DOORWATCH_S3_BUCKET` and `AWS_REGION`, and make AWS credentials available through a profile or environment variables. Without a bucket, the API says so and frames stay on the device.

## Tests

| Suite | What it covers | Run |
|---|---|---|
| Rules engine (35) | every agreed case: delivery at night, family home late, lingering then the handle, a fake courier, plus the 2-frame rule, the 5-minute window, edges and invariants | `cd web && npm test` |
| Visit tracker (9) | visits start and end, the alarm fires once per visit, returns, bell timing | `cd web && npm test` |
| Model output (11) | broken JSON, missing fields, `"true"` as text, invented appearance fields dropped | `cd web && npm test` |
| API (13) | request validation, problem+json errors that name the failing field | `cd backend && mvn test` |
| Privacy rule (7) | normal visits get no upload link | `cd backend && mvn test` |
| S3 signing (8) | runs offline with fake keys; links never contain the secret; only Doorwatch keys can be viewed | `cd backend && mvn test` |
| Database (13) | real Postgres 17 via Testcontainers: retries don't duplicate, timeline order, the 30-minute rule, closed stays closed, the score limit in the schema | `cd backend && mvn test` |
| Module boundaries (2) | Spring Modulith: features only use each other's public API | `cd backend && mvn test` |

CI runs both suites on every push ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)).

## Project layout

```
backend/   Spring Boot 4.2, one package per feature
  event/     visits, their timelines, the 30-minute rule, the cloud-storage check
  frames/    S3 signed links for flagged visits
  common/    CORS, error responses, health
  resources/db/migration/   Flyway schema
web/       Vite + TypeScript
  src/rules.ts, rulesConfig.ts   the decision logic and its numbers
  src/visit.ts                   splits the frame stream into visits
  src/analyze.ts                 behaviour questions to the model, strict parsing
  src/firebase.ts                hybrid model setup and App Check
docker-compose.yml   local Postgres
```

## Honest limits

- The demo uses a **webcam in place of a doorbell camera** and a **button in place of the doorbell**. The software is written for a door camera feed.
- **Offline means a local alarm in the house**, not a text message. Sending an SMS with no internet would need a phone as the camera.
- The model's accuracy on real door footage **has not been measured yet**. Until it is, treat the rules as the safety net, not the model.
- Point the camera at your own door. Avoid capturing the sidewalk or a neighbour's property.

## License

[MIT](LICENSE)
