import { describe, expect, it, vi } from "vitest";
import { DEFAULT_CFG } from "./adapt";
import { SIG_FIELDS, type Case } from "./memory";
import { describeError, LOCAL_KEY, MemoryStore, sanitizeCase, type RemoteBackend } from "./memoryStore";

const NOW = Date.parse("2026-11-29T15:00:00");

function memStorage(seed: Record<string, string> = {}) {
  const data = new Map(Object.entries(seed));
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
  };
}

const kase = (id: string, over: Partial<Case> = {}): Case => ({
  id, sig: SIG_FIELDS.map(() => 0.2), level: "FLAGGED", flaggedBy: "SCORE", score: 72, signs: ["PERIMETER"],
  label: null, startedAt: NOW - 1000, source: "live", ...over,
});

const offline = () => Promise.reject(Object.assign(new Error("off"), { code: "auth/operation-not-allowed" }));
const noCfg = () => Promise.reject(new Error("no remote config"));
const flush = () => new Promise((r) => setTimeout(r, 0));

/** A fake Firestore: keeps docs, streams them back on every write. */
function fakeBackend(initial: unknown[] = []) {
  const docs = new Map<string, unknown>(initial.map((d) => [(d as Case).id, d]));
  let push: ((d: unknown[]) => void) | null = null;
  let fail: ((e: unknown) => void) | null = null;
  const backend: RemoteBackend & { docs: typeof docs; fail(e: unknown): void; writeError: unknown } = {
    uid: "anon-1",
    docs,
    writeError: null,
    listen(onCases, onError) {
      push = onCases;
      fail = onError;
      onCases([...docs.values()]);
      return () => { push = null; };
    },
    async write(c) {
      if (backend.writeError) throw backend.writeError;
      docs.set(c.id, structuredClone(c));
      push?.([...docs.values()]);
    },
    fail(e) { fail?.(e); },
  };
  return backend;
}

describe("sanitizeCase", () => {
  it("keeps only the Case fields: no frames, no descriptions, sign kinds only", () => {
    const dirty = { ...kase("v1"), frame: "data:image/jpeg;base64,AAAA", description: "a person in a red coat", signs: ["PERIMETER", "wore a red coat", "TAKE"], reasons: ["went to the side"] };
    const c = sanitizeCase(dirty)!;
    expect(Object.keys(c).sort()).toEqual(["flaggedBy", "id", "label", "level", "score", "sig", "signs", "source", "startedAt"]);
    expect(c.signs).toEqual(["PERIMETER", "TAKE"]);
    expect(JSON.stringify(c)).not.toMatch(/coat|base64|side/);
  });

  it("rejects unusable ids, signatures and levels, and clamps numbers", () => {
    expect(sanitizeCase(kase("a/b"))).toBeNull(); // would break the Firestore path
    expect(sanitizeCase({ ...kase("v"), sig: [1, 2] })).toBeNull();
    expect(sanitizeCase({ ...kase("v"), level: "PANIC" })).toBeNull();
    expect(sanitizeCase(null)).toBeNull();
    const c = sanitizeCase({ ...kase("v"), sig: SIG_FIELDS.map(() => 3), score: 500, porch: "THEFT", label: "REAL", labelledAt: NOW })!;
    expect(c.sig.every((x) => x === 1)).toBe(true);
    expect(c.score).toBe(100);
    expect(c.porch).toBe("THEFT");
    expect(c.labelledAt).toBe(NOW);
  });
});

describe("MemoryStore, local fallback", () => {
  it("falls back to localStorage when Firebase isn't enabled, and says why", async () => {
    const storage = memStorage();
    const store = new MemoryStore({ connect: offline, remoteCfg: noCfg, storage, now: () => NOW });
    await store.init();
    expect(store.mode).toBe("local");
    expect(store.fallbackReason).toBe("anonymous sign-in is off in Firebase");
    expect(await store.put(kase("v1"))).toBe(true);
    const again = new MemoryStore({ connect: offline, remoteCfg: noCfg, storage });
    await again.init();
    expect(again.all().map((c) => c.id)).toEqual(["v1"]);
  });

  it("never stores NORMAL visits or malformed cases", async () => {
    const storage = memStorage();
    const store = new MemoryStore({ connect: offline, remoteCfg: noCfg, storage });
    await store.init();
    expect(await store.put(kase("n", { level: "NORMAL" }))).toBe(false);
    expect(await store.put({ ...kase("bad"), sig: [] })).toBe(false);
    expect(store.all()).toEqual([]);
  });

  it("writes only the Case fields to disk", async () => {
    const storage = memStorage();
    const store = new MemoryStore({ connect: offline, remoteCfg: noCfg, storage });
    await store.init();
    await store.put({ ...kase("v1"), frame: "AAAA", note: "tall person" } as Case);
    expect(storage.data.get(LOCAL_KEY)).not.toMatch(/AAAA|tall/);
  });

  it("label sets the time, clearing removes it, and re-putting keeps the label", async () => {
    let now = NOW;
    const store = new MemoryStore({ connect: offline, remoteCfg: noCfg, storage: memStorage(), now: () => now });
    await store.init();
    await store.put(kase("v1"));
    expect(await store.label("v1", "FINE")).toBe(true);
    expect(store.get("v1")).toMatchObject({ label: "FINE", labelledAt: NOW });
    await store.put(kase("v1", { score: 80 })); // the same visit updated later
    expect(store.get("v1")).toMatchObject({ label: "FINE", labelledAt: NOW, score: 80 });
    now += 5;
    await store.label("v1", null);
    expect(store.get("v1")!.label).toBeNull();
    expect(store.get("v1")!.labelledAt).toBeUndefined();
    expect(await store.label("missing", "REAL")).toBe(false);
  });

  it("keeps working when storage throws", async () => {
    const storage = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
    const store = new MemoryStore({ connect: offline, remoteCfg: noCfg, storage });
    await store.init();
    expect(await store.put(kase("v1"))).toBe(true);
    expect(store.all()).toHaveLength(1);
  });

  it("falls back when sign-in never answers", async () => {
    const store = new MemoryStore({ connect: () => new Promise(() => {}), remoteCfg: noCfg, storage: memStorage(), timeoutMs: 20 });
    await store.init();
    expect(store.mode).toBe("local");
    expect(store.fallbackReason).toContain("timed out");
  });

  it("onChange gets every case and can unsubscribe", async () => {
    const store = new MemoryStore({ connect: offline, remoteCfg: noCfg, storage: memStorage() });
    await store.init();
    const seen = vi.fn();
    const off = store.onChange(seen);
    await store.put(kase("v1"));
    expect(seen).toHaveBeenLastCalledWith([expect.objectContaining({ id: "v1" })]);
    off();
    await store.put(kase("v2"));
    expect(seen).toHaveBeenCalledTimes(1);
  });
});

describe("MemoryStore, Firestore", () => {
  it("reads and writes through the backend once signed in", async () => {
    const backend = fakeBackend([kase("remote1", { label: "REAL", labelledAt: NOW })]);
    const store = new MemoryStore({ connect: async () => backend, remoteCfg: noCfg, storage: memStorage() });
    await store.init();
    expect(store.mode).toBe("firestore");
    expect(store.uid).toBe("anon-1");
    expect(store.all().map((c) => c.id)).toEqual(["remote1"]);
    await store.put(kase("v2"));
    await flush();
    expect(backend.docs.has("v2")).toBe(true);
    await store.label("v2", "FINE");
    await flush();
    expect(backend.docs.get("v2")).toMatchObject({ label: "FINE" });
  });

  it("uploads cases that were saved while memory was local-only", async () => {
    const storage = memStorage({ [LOCAL_KEY]: JSON.stringify([kase("old-local")]) });
    const backend = fakeBackend();
    const store = new MemoryStore({ connect: async () => backend, remoteCfg: noCfg, storage });
    await store.init();
    await flush();
    expect(backend.docs.has("old-local")).toBe(true);
    expect(store.all().map((c) => c.id)).toEqual(["old-local"]);
  });

  it("switches to local, keeping its cases, when a write is refused", async () => {
    const storage = memStorage();
    const backend = fakeBackend([kase("r1")]);
    const store = new MemoryStore({ connect: async () => backend, remoteCfg: noCfg, storage });
    await store.init();
    backend.writeError = Object.assign(new Error("no"), { code: "permission-denied" });
    await store.put(kase("v2"));
    await flush();
    expect(store.mode).toBe("local");
    expect(store.fallbackReason).toBe("the Firestore rules refused this browser");
    const saved = JSON.parse(storage.data.get(LOCAL_KEY)!).map((c: Case) => c.id);
    expect(saved).toEqual(["r1", "v2"]);
  });

  it("switches to local when the listener fails, or fails before the first snapshot", async () => {
    const backend = fakeBackend();
    const store = new MemoryStore({ connect: async () => backend, remoteCfg: noCfg, storage: memStorage() });
    await store.init();
    backend.fail({ code: "unavailable" });
    expect(store.mode).toBe("local");

    const broken: RemoteBackend = { uid: "x", listen: (_ok, err) => { err({ code: "failed-precondition" }); return () => {}; }, write: async () => {} };
    const second = new MemoryStore({ connect: async () => broken, remoteCfg: noCfg, storage: memStorage() });
    await second.init();
    expect(second.mode).toBe("local");
    expect(second.fallbackReason).toBe("the Firestore database isn't set up");
  });

  it("drops bad documents coming back from the backend", async () => {
    const backend = fakeBackend([kase("ok"), { id: "bad", sig: "x" }, { ...kase("extra"), face: "..." }]);
    const store = new MemoryStore({ connect: async () => backend, remoteCfg: noCfg, storage: memStorage() });
    await store.init();
    expect(store.all().map((c) => c.id).sort()).toEqual(["extra", "ok"]);
    expect(store.get("extra")).not.toHaveProperty("face");
  });
});

describe("MemoryStore, Remote Config", () => {
  it("clamps what Remote Config sends through the floors", async () => {
    const store = new MemoryStore({ connect: offline, remoteCfg: async () => ({ radius: 3, k: 50, minFine: 0 }), storage: memStorage() });
    await store.init();
    expect(store.cfg).toEqual({ radius: 0.5, k: 5, minFine: 2 });
  });

  it("keeps the defaults when Remote Config fails", async () => {
    const store = new MemoryStore({ connect: offline, remoteCfg: noCfg, storage: memStorage() });
    await store.init();
    expect(store.cfg).toEqual({ ...DEFAULT_CFG });
  });
});

describe("describeError", () => {
  it("turns Firebase codes into plain words", () => {
    expect(describeError({ code: "auth/admin-restricted-operation" })).toBe("anonymous sign-in is off in Firebase");
    expect(describeError({ code: "not-found" })).toBe("the Firestore database isn't set up");
    expect(describeError(new Error("boom"))).toBe("boom");
    expect(describeError(undefined)).toBe("Firebase isn't available");
  });
});
