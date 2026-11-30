import { initializeApp } from "firebase/app";
import { initializeAppCheck, ReCaptchaEnterpriseProvider } from "firebase/app-check";
import { getAI, getGenerativeModel, GoogleAIBackend, InferenceMode, Schema } from "firebase/ai";

export const app = initializeApp({
  apiKey: import.meta.env.VITE_FB_API_KEY,
  authDomain: import.meta.env.VITE_FB_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FB_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FB_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FB_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FB_APP_ID,
});

// Local dev only: prints an App Check debug token in the console.
if (import.meta.env.DEV) {
  (self as any).FIREBASE_APPCHECK_DEBUG_TOKEN = true;
}
initializeAppCheck(app, {
  provider: new ReCaptchaEnterpriseProvider(import.meta.env.VITE_RECAPTCHA_SITE_KEY),
  isTokenAutoRefreshEnabled: true,
});

const ai = getAI(app, { backend: new GoogleAIBackend() });

/** The behaviour questions, as JSON. Never asks about appearance. */
const locations = ["DOOR", "SIDE", "AWAY", "UNKNOWN"];
const packageActions = ["NONE", "PUTTING_DOWN", "PICKING_UP", "CARRYING"];

// On-device (Chrome's Prompt API) takes a plain JSON Schema.
const onDeviceSchema = {
  type: "object",
  properties: {
    personVisible: { type: "boolean" },
    location: { type: "string", enum: locations },
    packageAction: { type: "string", enum: packageActions },
    packageAtDoor: { type: "boolean" },
    triedHandle: { type: "boolean" },
    lookingInWindow: { type: "boolean" },
  },
  required: ["personVisible", "location", "packageAction", "packageAtDoor", "triedHandle", "lookingInWindow"],
};

// Cloud takes the Firebase Schema builder.
const cloudSchema = Schema.object({
  properties: {
    personVisible: Schema.boolean(),
    location: Schema.enumString({ enum: locations }),
    packageAction: Schema.enumString({ enum: packageActions }),
    packageAtDoor: Schema.boolean(),
    triedHandle: Schema.boolean(),
    lookingInWindow: Schema.boolean(),
  },
});

/** Scores every frame. Prefers on-device; falls back to cloud while Nano downloads. */
export const frameModel = getGenerativeModel(ai, {
  mode: InferenceMode.PREFER_ON_DEVICE,
  onDeviceParams: {
    createOptions: {
      expectedInputs: [{ type: "image" }],
      expectedOutputs: [{ type: "text", languages: ["en"] }],
    },
    promptOptions: { responseConstraint: onDeviceSchema },
  },
  inCloudParams: {
    model: "gemini-3.5-flash-lite",
    generationConfig: { responseMimeType: "application/json", responseSchema: cloudSchema },
  },
});

/**
 * The second opinion on a flagged visit. Cloud only: it looks at several frames together
 * and writes the incident report, which is the part the bigger model does better.
 */
export const reviewModel = getGenerativeModel(ai, {
  mode: InferenceMode.ONLY_IN_CLOUD,
  inCloudParams: {
    model: "gemini-3.5-flash-lite",
    // Temperature 0: the porch check and second opinion should give the same answer for the same frames.
    generationConfig: { responseMimeType: "application/json", temperature: 0 },
  },
});
