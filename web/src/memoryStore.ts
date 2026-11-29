import type { Firestore } from "firebase/firestore";
import { clampCfg, DEFAULT_CFG, type AdaptCfg } from "./adapt";
import { SIG_FIELDS, type Case, type CaseLabel } from "./memory";

/**
 * Where remembered visits live.
 *  - "firestore": homes/{uid}/cases/{id}, signed in anonymously. The uid proves "this browser", not "this household".
 *  - "local": this browser's localStorage, used whenever Firebase Auth or Firestore isn't enabled or fails.
 * Only the Case fields are ever written: no frames, no images, no text describing a person.
 */
export type StoreMode = "firestore" | "local";

/** What the store needs from a remote backend: Firestore in the app, a fake in tests. */
export interface RemoteBackend {
  uid: string;
  /** Streams every stored case (raw documents). Calls onError once if the backend fails. Returns unsubscribe. */
  listen(onCases: (docs: unknown[]) => void, onError: (err: unknown) => void): () => void;
  write(c: Case): Promise<void>;
}

type StorageLike = Pick<Storage, "getItem" | "setItem">;

export interface MemoryStoreOptions {
  /** Defaults to anonymous sign-in plus Firestore with a persistent local cache. */
  connect?: () => Promise<RemoteBackend>;
  /** Defaults to Remote Config keys mem_radius, mem_k, mem_min_fine. Failures are ignored. */
  remoteCfg?: () => Promise<Partial<AdaptCfg>>;
  /** Defaults to window.localStorage. Pass null to keep nothing on disk. */
  storage?: StorageLike | null;
  now?: () => number;
  /** How long to wait for sign-in, the first snapshot and Remote Config. */
  timeoutMs?: number;
}

export const LOCAL_KEY = "doorwatch.memory.v1";
const MAX_LOCAL = 500;

const LEVELS = ["NORMAL", "WATCHING", "FLAGGED"] as const;
const FLAGGED_BY = ["SIGNS", "SCORE"] as const;
const SIGN_KINDS = ["LINGER", "CONTACT", "PERIMETER", "TAKE"] as const;
const PORCH = ["THEFT", "DELIVERY", "NONE", "UNSURE"] as const;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;

const isIn = <T extends string>(list: readonly T[], v: unknown): v is T => typeof v === "string" && (list as readonly string[]).includes(v);
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * Rebuilds a Case from anything, keeping only the known fields with valid values.
 * Unknown fields (a frame, a description, a note) are dropped, signs keep only the four kinds.
 * Returns null when the id, signature, level or start time is unusable.
 */
export function sanitizeCase(x: unknown): Case | null {
  if (typeof x !== "object" || x === null) return null;
  const r = x as Record<string, unknown>;
  if (typeof r.id !== "string" || !ID.test(r.id)) return null;
  if (!Array.isArray(r.sig) || r.sig.length !== SIG_FIELDS.length || !r.sig.every(finite)) return null;
  if (!isIn(LEVELS, r.level)) return null;
  if (!finite(r.startedAt)) return null;
  const label: CaseLabel | null = r.label === "REAL" || r.label === "FINE" ? r.label : null;
  const c: Case = {
    id: r.id,
    sig: (r.sig as number[]).map((v) => Math.min(1, Math.max(0, v))),
    level: r.level,
    flaggedBy: isIn(FLAGGED_BY, r.flaggedBy) ? r.flaggedBy : null,
    score: finite(r.score) ? Math.min(100, Math.max(0, r.score)) : 0,
    signs: Array.isArray(r.signs) ? [...new Set(r.signs.filter((s): s is string => isIn(SIGN_KINDS, s)))] : [],
    label,
    startedAt: r.startedAt,
    source: r.source === "test" ? "test" : "live",
  };
  if (isIn(PORCH, r.porch)) c.porch = r.porch;
  if (label && finite(r.labelledAt)) c.labelledAt = r.labelledAt;
  return c;
}

function errorCode(err: unknown): string {
  if (typeof err === "object" && err !== null && typeof (err as { code?: unknown }).code === "string") return (err as { code: string }).code;
  return "";
}

/** A short plain reason for the page, e.g. why memory is only on this device. */
export function describeError(err: unknown): string {
  const code = errorCode(err);
  if (code === "auth/operation-not-allowed" || code === "auth/admin-restricted-operation") return "anonymous sign-in is off in Firebase";
  if (code.startsWith("auth/")) return `sign-in failed (${code})`;
  if (code === "permission-denied") return "the Firestore rules refused this browser";
  if (code === "failed-precondition" || code === "not-found") return "the Firestore database isn't set up";
  if (code === "unavailable") return "Firestore can't be reached";
  if (code) return `Firestore error (${code})`;
  return err instanceof Error && err.message ? err.message : "Firebase isn't available";
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null; // blocked site data
  }
}

/** Anonymous sign-in, then Firestore with a persistent local cache, so memory works offline too. */
async function connectFirestore(): Promise<RemoteBackend> {
  const [{ app }, authSdk, fs] = await Promise.all([import("./firebase"), import("firebase/auth"), import("firebase/firestore")]);
  const auth = authSdk.getAuth(app);
  await auth.authStateReady();
  const user = auth.currentUser ?? (await authSdk.signInAnonymously(auth)).user;
  let db: Firestore;
  try {
    db = fs.initializeFirestore(app, { localCache: fs.persistentLocalCache({ tabManager: fs.persistentMultipleTabManager() }) });
  } catch {
    db = fs.getFirestore(app); // already initialised (hot reload)
  }
  const col = fs.collection(db, "homes", user.uid, "cases");
  return {
    uid: user.uid,
    listen: (onCases, onError) => fs.onSnapshot(col, (snap) => onCases(snap.docs.map((d) => d.data())), onError),
    write: (c) => fs.setDoc(fs.doc(col, c.id), { ...c }),
  };
}

/** Remote Config: mem_radius, mem_k, mem_min_fine. The store clamps whatever comes back. */
async function fetchRemoteCfg(): Promise<Partial<AdaptCfg>> {
  const [{ app }, rc] = await Promise.all([import("./firebase"), import("firebase/remote-config")]);
  const config = rc.getRemoteConfig(app);
  config.settings.minimumFetchIntervalMillis = 60 * 60 * 1000;
  config.settings.fetchTimeoutMillis = 5000;
  config.defaultConfig = { mem_radius: DEFAULT_CFG.radius, mem_k: DEFAULT_CFG.k, mem_min_fine: DEFAULT_CFG.minFine };
  await rc.fetchAndActivate(config);
  return { radius: rc.getNumber(config, "mem_radius"), k: rc.getNumber(config, "mem_k"), minFine: rc.getNumber(config, "mem_min_fine") };
}

export class MemoryStore {
  mode: StoreMode = "local";
  /** The memory settings to pass to adapt(), already clamped to the floors. */
  cfg: AdaptCfg = clampCfg(DEFAULT_CFG);
  /** The anonymous user id when Firestore is live. */
  uid: string | null = null;
  /** Why memory is local-only, in plain words, or null when Firestore is live. */
  fallbackReason: string | null = null;

  private cases = new Map<string, Case>();
  private listeners = new Set<(cases: Case[]) => void>();
  private backend: RemoteBackend | null = null;
  private unlisten: (() => void) | null = null;
  private started: Promise<void> | null = null;
  private opts: MemoryStoreOptions;
  private storage: StorageLike | null;
  private now: () => number;

  constructor(opts: MemoryStoreOptions = {}) {
    this.opts = opts;
    this.storage = opts.storage === undefined ? defaultStorage() : opts.storage;
    this.now = opts.now ?? Date.now;
  }

  /** Loads local cases at once, then tries Firestore. Never throws. Safe to call more than once. */
  init(): Promise<void> {
    this.started ??= this.start();
    return this.started;
  }

  /** Every case, oldest first. */
  all(): Case[] {
    return [...this.cases.values()].sort((a, b) => a.startedAt - b.startedAt);
  }

  get(id: string): Case | undefined {
    return this.cases.get(id);
  }

  /**
   * Stores a visit. Returns false (and stores nothing) for NORMAL visits or a malformed case:
   * normal visits never leave the device. Re-putting a visit keeps the family's label.
   */
  async put(input: Case): Promise<boolean> {
    const c = sanitizeCase(input);
    if (!c || c.level === "NORMAL") return false;
    const old = this.cases.get(c.id);
    if (old?.label && !c.label) {
      c.label = old.label;
      if (old.labelledAt !== undefined) c.labelledAt = old.labelledAt;
    }
    this.cases.set(c.id, c);
    this.persist(c);
    this.emit();
    return true;
  }

  /** The family's answer: REAL, FINE, or null to clear it. Returns false if the visit isn't stored. */
  async label(id: string, label: CaseLabel | null): Promise<boolean> {
    const old = this.cases.get(id);
    if (!old) return false;
    const c: Case = { ...old, label };
    delete c.labelledAt;
    if (label) c.labelledAt = this.now();
    this.cases.set(id, c);
    this.persist(c);
    this.emit();
    return true;
  }

  /** Called with every case after each change. Returns an unsubscribe function. */
  onChange(cb: (cases: Case[]) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private async start(): Promise<void> {
    const local = this.loadLocal();
    for (const c of local) this.cases.set(c.id, c);
    this.emit();

    const timeout = this.opts.timeoutMs ?? 8000;
    const cfgDone = withTimeout((this.opts.remoteCfg ?? fetchRemoteCfg)(), timeout, "Remote Config")
      .then((cfg) => { this.cfg = clampCfg(cfg); })
      .catch(() => { /* defaults stand */ });

    try {
      const backend = await withTimeout((this.opts.connect ?? connectFirestore)(), timeout, "sign-in");
      await new Promise<void>((resolve, reject) => {
        let first = true;
        const timer = setTimeout(() => {
          if (first) { first = false; reject(new Error("Firestore didn't answer in time")); }
        }, timeout);
        this.unlisten = backend.listen(
          (docs) => {
            this.fromRemote(docs);
            if (first) { first = false; clearTimeout(timer); resolve(); }
          },
          (err) => {
            if (first) { first = false; clearTimeout(timer); reject(err); }
            else this.fallBack(err);
          },
        );
      });
      this.backend = backend;
      this.uid = backend.uid;
      this.mode = "firestore";
      this.fallbackReason = null;
      // Cases saved while memory was local-only (before now or during start-up) go up once Firestore works.
      for (const c of this.loadLocal()) {
        if (!this.cases.has(c.id)) {
          this.cases.set(c.id, c);
          this.persist(c);
        }
      }
    } catch (err) {
      this.fallBack(err);
    }
    await cfgDone;
    this.emit();
  }

  private fromRemote(docs: unknown[]): void {
    const next = new Map<string, Case>();
    for (const d of docs) {
      const c = sanitizeCase(d);
      if (c) next.set(c.id, c);
    }
    this.cases = next;
    this.emit();
  }

  private persist(c: Case): void {
    if (this.mode === "firestore" && this.backend) {
      // Not awaited: Firestore resolves only when the server confirms, and offline writes wait in its cache.
      this.backend.write(c).catch((err) => this.fallBack(err));
    } else {
      this.saveLocal();
    }
  }

  private fallBack(err: unknown): void {
    this.unlisten?.();
    this.unlisten = null;
    this.backend = null;
    this.uid = null;
    this.mode = "local";
    this.fallbackReason = describeError(err);
    this.saveLocal(); // keep whatever was already in memory
    this.emit();
  }

  private loadLocal(): Case[] {
    try {
      const raw = this.storage?.getItem(LOCAL_KEY);
      const list: unknown = raw ? JSON.parse(raw) : [];
      return Array.isArray(list) ? list.map(sanitizeCase).filter((c): c is Case => c !== null) : [];
    } catch {
      return [];
    }
  }

  private saveLocal(): void {
    try {
      this.storage?.setItem(LOCAL_KEY, JSON.stringify(this.all().slice(-MAX_LOCAL)));
    } catch {
      // full or blocked storage: the cases stay in memory for this session
    }
  }

  private emit(): void {
    const all = this.all();
    for (const cb of this.listeners) {
      try {
        cb(all);
      } catch {
        // one bad listener doesn't stop the others
      }
    }
  }
}
