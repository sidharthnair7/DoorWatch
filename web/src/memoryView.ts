import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { FXAAPass } from "three/examples/jsm/postprocessing/FXAAPass.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { CSS2DObject, CSS2DRenderer } from "three/examples/jsm/renderers/CSS2DRenderer.js";
import { describeCase, SIG, type Case } from "./memory";

/**
 * The case memory as a 3D field of discs (ported from StreetProof's DiscField: instanced discs,
 * subtle bloom, CSS2D labels, spring-animated layouts). One disc per remembered visit, on fixed axes:
 *   x = time at the door, y = contact (handle + window shares), z = package (-1 dropped off, 0 none, +1 taken).
 * Colour is the family's answer, size is the rule score. Nothing here is a picture of a person.
 */

/** Size of the field in scene units. */
export const FIELD = { width: 16, height: 8, depth: 8 } as const;

export const COLORS = {
  REAL: "#ef5a4c",
  FINE: "#6faf86",
  UNLABELLED: "#f0b254",
  ring: "#7A7D85",
  background: "#18202b",
  axis: "#3A3F48",
  grid: "#23272E",
  link: "#E8E6E1",
  text: "#9A9890",
  surface: "#1D2026",
  line: "#2C3038",
  ink: "#E8E6E1",
} as const;

const clamp01 = (x: number) => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0);

/** Handle and window shares added, capped at 1. */
export function contactOf(sig: readonly number[]): number {
  return clamp01((sig[SIG.triedHandle] ?? 0) + (sig[SIG.lookingInWindow] ?? 0));
}

/** +1 taken, -1 dropped off, 0 neither. Taking wins if both were seen. */
export function packageOf(sig: readonly number[]): -1 | 0 | 1 {
  if ((sig[SIG.tookPackage] ?? 0) >= 0.5) return 1;
  if ((sig[SIG.droppedOff] ?? 0) >= 0.5) return -1;
  return 0;
}

/** Small fixed offset from the id, so visits with identical numbers don't hide behind each other. Visual only. */
export function jitter(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return (((h >>> 0) % 1000) / 1000 - 0.5) * 0.7;
}

/** Where a case sits in the field. */
export function casePosition(c: Pick<Case, "id" | "sig">): [number, number, number] {
  return [
    (clamp01(c.sig[SIG.timePresent] ?? 0) - 0.5) * FIELD.width,
    (contactOf(c.sig) - 0.5) * FIELD.height,
    packageOf(c.sig) * (FIELD.depth / 2) + jitter(c.id),
  ];
}

export function caseColor(c: Pick<Case, "label">): string {
  return c.label === "REAL" ? COLORS.REAL : c.label === "FINE" ? COLORS.FINE : COLORS.UNLABELLED;
}

/** Disc diameter from the rule score (0..100). */
export function discScale(score: number): number {
  return 0.6 + 0.9 * clamp01(score / 100);
}

/** Hex as raw linear values, so the colours on screen match the palette exactly (as in DiscField). */
function rawColor(hex: string, out = new THREE.Color()): THREE.Color {
  const v = parseInt(hex.replace("#", ""), 16);
  return out.setRGB(((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255, THREE.LinearSRGBColorSpace);
}

/** Critically damped spring, 0 to 1. */
function spring(elapsedS: number, omega: number): number {
  const x = omega * Math.max(0, elapsedS);
  return 1 - (1 + x) * Math.exp(-x);
}

const DROP_HEIGHT = 7;
const scratch = new THREE.Object3D();
const scratchColor = new THREE.Color();
const WHITE = new THREE.Color(1, 1, 1);

interface Slot {
  c: Case;
  from: THREE.Vector3;
  to: THREE.Vector3;
  cur: THREE.Vector3;
  s0: number;
  s1: number;
  s: number;
}

function shortId(id: string): string {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(id)) return id.slice(0, 8);
  return id.length > 28 ? id.slice(0, 25) + "..." : id;
}

function labelWords(c: Case): string {
  const answer = c.label === "REAL" ? "you confirmed it was real" : c.label === "FINE" ? "you marked it fine" : "not labelled yet";
  return c.source === "test" ? `${answer} (test clip)` : answer;
}

export class MemoryView {
  private onScreen = true;
  private visibility: IntersectionObserver | null = null;
  /** Called when a disc is clicked, or with null when the selection is cleared. */
  onSelect: ((c: Case | null) => void) | null = null;

  private host: HTMLElement;
  private renderer: THREE.WebGLRenderer;
  private labelRenderer: CSS2DRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(40, 1, 0.1, 500);
  private controls: OrbitControls;
  private composer: EffectComposer;
  private bloom: UnrealBloomPass;
  private discGeo = new THREE.CircleGeometry(0.5, 48);
  private discMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
  private ringGeo = new THREE.RingGeometry(0.6, 0.68, 48);
  private ringMat = new THREE.MeshBasicMaterial({ color: rawColor(COLORS.ring) });
  private linkGeo = new THREE.BufferGeometry();
  private linkMat = new THREE.LineBasicMaterial({ color: rawColor(COLORS.link), transparent: true, opacity: 0 });
  private links = new THREE.LineSegments(this.linkGeo, this.linkMat);
  private frame: THREE.LineSegments;
  private axisLabels = new THREE.Group();
  private discs: THREE.InstancedMesh | null = null;
  private rings: THREE.InstancedMesh | null = null;
  private capacity = 0;
  private slots: Slot[] = [];
  private highlightId: string | null = null;
  private neighbourIds: string[] = [];
  private highlightStart = 0;
  private selectedId: string | null = null;
  private animStart = 0;
  private animating = false;
  private raycaster = new THREE.Raycaster();
  private pointer = new THREE.Vector2();
  private downAt = { x: 0, y: 0 };
  private lastHover = 0;
  private tooltip: HTMLDivElement;
  private empty: HTMLDivElement;
  private legend: HTMLDivElement;
  private resizeObserver: ResizeObserver;
  private raf = 0;
  private disposed = false;

  constructor(host: HTMLElement) {
    this.host = host;
    if (getComputedStyle(host).position === "static") host.style.position = "relative";
    host.style.overflow = "hidden";

    this.renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.setClearColor(rawColor(COLORS.background), 1);
    this.renderer.domElement.style.display = "block";
    host.appendChild(this.renderer.domElement);

    this.labelRenderer = new CSS2DRenderer();
    Object.assign(this.labelRenderer.domElement.style, { position: "absolute", inset: "0", pointerEvents: "none" });
    host.appendChild(this.labelRenderer.domElement);

    this.camera.position.set(14, 8, 19);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.minDistance = 8;
    this.controls.maxDistance = 60;
    this.controls.target.set(0, 0, 0);

    this.frame = this.buildFrame();
    this.scene.add(this.frame, this.links, this.axisLabels);
    this.buildAxisLabels();

    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.3, 0.2, 0.8); // subtle: only bright discs glow
    this.composer.addPass(this.bloom);
    this.composer.addPass(new FXAAPass());
    this.composer.addPass(new OutputPass());

    this.tooltip = this.overlay({
      position: "absolute", display: "none", pointerEvents: "none", maxWidth: "260px", padding: "8px 10px",
      background: COLORS.surface, border: `1px solid ${COLORS.line}`, borderRadius: "6px", color: COLORS.ink,
      font: "12px/1.45 'IBM Plex Sans', system-ui, sans-serif", zIndex: "2",
    });
    this.empty = this.overlay({
      position: "absolute", inset: "0", display: "flex", alignItems: "center", justifyContent: "center", padding: "16px",
      textAlign: "center", pointerEvents: "none", color: COLORS.text, font: "13px/1.5 'IBM Plex Sans', system-ui, sans-serif",
    });
    this.empty.textContent = "No remembered visits yet. Flagged and watched visits appear here once they're stored.";
    this.legend = this.overlay({
      position: "absolute", left: "10px", bottom: "8px", display: "flex", flexWrap: "wrap", gap: "4px 12px", pointerEvents: "none",
      color: COLORS.text, font: "11px/1.4 'Overpass Mono', ui-monospace, monospace",
    });
    for (const [text, color, ring] of [["real", COLORS.REAL, false], ["fine", COLORS.FINE, false], ["not labelled", COLORS.UNLABELLED, false], ["test clip", "transparent", true]] as const) {
      const item = document.createElement("span");
      const dot = document.createElement("i");
      Object.assign(dot.style, {
        display: "inline-block", width: "8px", height: "8px", borderRadius: "50%", marginRight: "5px", verticalAlign: "-1px",
        background: color, boxShadow: ring ? `inset 0 0 0 1.5px ${COLORS.ring}` : "none",
      });
      item.append(dot, text);
      this.legend.appendChild(item);
    }

    const canvas = this.renderer.domElement;
    canvas.addEventListener("pointerdown", this.onPointerDown);
    canvas.addEventListener("click", this.onClick);
    canvas.addEventListener("pointermove", this.onPointerMove);
    canvas.addEventListener("pointerleave", this.onPointerLeave);

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(host);
    // Don't draw while the field is scrolled out of view: it would compete with person tracking.
    this.visibility = new IntersectionObserver(([e]) => { this.onScreen = e.isIntersecting; });
    this.visibility.observe(host);
    this.resize();
    this.raf = requestAnimationFrame(this.tick);
  }

  /** Slowly turns the field on its own (the landing page). Dragging still works. */
  setAutoRotate(on: boolean, speed = 0.6): void {
    this.controls.autoRotate = on;
    this.controls.autoRotateSpeed = speed;
  }

  /** Shows these cases. Cases already shown glide to their new place; new ones drop in. */
  setCases(cases: Case[]): void {
    const old = new Map(this.slots.map((s) => [s.c.id, s]));
    this.slots = cases.map((c) => {
      const to = new THREE.Vector3(...casePosition(c));
      const prev = old.get(c.id);
      const s1 = discScale(c.score);
      if (prev) return { c, from: prev.cur.clone(), to, cur: prev.cur.clone(), s0: prev.s, s1, s: prev.s };
      const from = to.clone().add(new THREE.Vector3(0, DROP_HEIGHT, 0));
      return { c, from, to, cur: from.clone(), s0: 0, s1, s: 0 };
    });
    this.ensureCapacity(this.slots.length);
    this.startAnimation();
    this.applyColors();
    this.empty.style.display = this.slots.length === 0 ? "flex" : "none";
  }

  /** Marks the newest visit: it drops in again and lines are drawn to the neighbours memory used. */
  highlight(newId: string, neighbourIds: string[]): void {
    this.highlightId = newId;
    this.neighbourIds = neighbourIds.filter((id) => id !== newId);
    this.highlightStart = performance.now();
    const slot = this.slots.find((s) => s.c.id === newId);
    if (slot) {
      for (const s of this.slots) {
        s.from.copy(s.cur);
        s.s0 = s.s;
      }
      slot.from.copy(slot.to).add(new THREE.Vector3(0, DROP_HEIGHT, 0));
      slot.s0 = 0;
      this.startAnimation();
    }
    this.applyColors();
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.resizeObserver.disconnect();
    this.visibility?.disconnect();
    const canvas = this.renderer.domElement;
    canvas.removeEventListener("pointerdown", this.onPointerDown);
    canvas.removeEventListener("click", this.onClick);
    canvas.removeEventListener("pointermove", this.onPointerMove);
    canvas.removeEventListener("pointerleave", this.onPointerLeave);
    this.controls.dispose();
    for (const child of [...this.axisLabels.children]) (child as CSS2DObject).element.remove();
    this.discs?.dispose();
    this.rings?.dispose();
    for (const d of [this.discGeo, this.ringGeo, this.linkGeo, this.frame.geometry]) d.dispose();
    for (const m of [this.discMat, this.ringMat, this.linkMat, this.frame.material as THREE.Material]) m.dispose();
    this.composer.dispose();
    this.renderer.dispose();
    canvas.remove();
    this.labelRenderer.domElement.remove();
    this.tooltip.remove();
    this.empty.remove();
    this.legend.remove();
  }

  // ---- building ----

  private overlay(style: Partial<CSSStyleDeclaration>): HTMLDivElement {
    const el = document.createElement("div");
    Object.assign(el.style, style);
    this.host.appendChild(el);
    return el;
  }

  /** Three axis lines from one corner, plus faint guide lines on the three package planes. */
  private buildFrame(): THREE.LineSegments {
    const w = FIELD.width / 2, h = FIELD.height / 2, d = FIELD.depth / 2;
    const pts = [
      -w, -h, 0, w, -h, 0,   // time at door
      -w, -h, 0, -w, h, 0,   // contact
      -w, -h, -d, -w, -h, d, // package
      -w, -h, d, w, -h, d,   // taken plane
      -w, -h, -d, w, -h, -d, // dropped-off plane
      -w, h, 0, w, h, 0,     // top of the contact scale
    ];
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
    const colors: number[] = [];
    const axis = rawColor(COLORS.axis), grid = rawColor(COLORS.grid);
    for (let i = 0; i < pts.length / 6; i++) {
      const c = i < 3 ? axis : grid;
      colors.push(c.r, c.g, c.b, c.r, c.g, c.b);
    }
    geo.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
    return new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ vertexColors: true }));
  }

  private buildAxisLabels(): void {
    const w = FIELD.width / 2, h = FIELD.height / 2, d = FIELD.depth / 2;
    const add = (text: string, x: number, y: number, z: number, main: boolean) => {
      const el = document.createElement("div");
      el.textContent = text;
      Object.assign(el.style, {
        color: main ? COLORS.ink : COLORS.text,
        font: `${main ? 12 : 11}px/1.2 'Overpass Mono', ui-monospace, monospace`,
        letterSpacing: "0.02em",
        whiteSpace: "nowrap",
        opacity: main ? "0.9" : "0.75",
      });
      const obj = new CSS2DObject(el);
      obj.position.set(x, y, z);
      this.axisLabels.add(obj);
    };
    add("time at door", w + 1.6, -h, 0, true);
    add("0 s", -w, -h - 0.7, 0, false);
    add("60 s+", w, -h - 1.3, 0, false);
    add("contact", -w, h + 0.8, 0, true);
    add("none", -w - 1, -h + 0.3, 0, false);
    add("package taken / dropped", -w - 0.5, -h - 1.1, d + 1.6, true);
    add("taken", w + 0.8, -h, d, false);
    add("dropped off", w + 1.2, -h, -d, false);
  }

  private ensureCapacity(n: number): void {
    if (this.discs && this.capacity >= n) return;
    this.capacity = Math.max(64, n * 2);
    for (const m of [this.discs, this.rings]) {
      if (m) {
        this.scene.remove(m);
        m.dispose();
      }
    }
    const make = (geo: THREE.BufferGeometry, mat: THREE.Material) => {
      const m = new THREE.InstancedMesh(geo, mat, this.capacity);
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      m.frustumCulled = false;
      m.count = 0;
      this.scene.add(m);
      return m;
    };
    this.discs = make(this.discGeo, this.discMat);
    this.discs.setColorAt(0, WHITE); // creates the per-disc colour buffer
    this.rings = make(this.ringGeo, this.ringMat);
  }

  private applyColors(): void {
    if (!this.discs) return;
    const near = new Set(this.neighbourIds);
    this.slots.forEach((slot, i) => {
      rawColor(caseColor(slot.c), scratchColor);
      if (slot.c.source === "test") scratchColor.multiplyScalar(0.55);
      if (slot.c.id === this.highlightId || slot.c.id === this.selectedId) scratchColor.lerp(WHITE, 0.35);
      else if (near.has(slot.c.id)) scratchColor.lerp(WHITE, 0.15);
      this.discs!.setColorAt(i, scratchColor);
    });
    if (this.discs.instanceColor) this.discs.instanceColor.needsUpdate = true;
  }

  private startAnimation(): void {
    this.animStart = performance.now();
    this.animating = true;
  }

  // ---- every frame ----

  private tick = (now: number) => {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.tick);
    if (!this.onScreen) return;
    if (this.animating) {
      const p = Math.min(1, spring((now - this.animStart) / 1000, 7));
      for (const s of this.slots) {
        s.cur.lerpVectors(s.from, s.to, p);
        s.s = s.s0 + (s.s1 - s.s0) * p;
      }
      if (p >= 0.9995) {
        for (const s of this.slots) {
          s.cur.copy(s.to);
          s.s = s.s1;
        }
        this.animating = false;
      }
    }
    this.controls.update();
    this.writeMatrices();
    this.updateLinks(now);
    this.composer.render();
    this.labelRenderer.render(this.scene, this.camera);
  };

  /** Discs and rings always face the camera, so the field reads the same from any angle. */
  private writeMatrices(): void {
    if (!this.discs || !this.rings) return;
    let r = 0;
    this.slots.forEach((slot, i) => {
      scratch.position.copy(slot.cur);
      scratch.quaternion.copy(this.camera.quaternion);
      scratch.scale.setScalar(slot.s);
      scratch.updateMatrix();
      this.discs!.setMatrixAt(i, scratch.matrix);
      if (slot.c.source === "test") this.rings!.setMatrixAt(r++, scratch.matrix);
    });
    this.discs.count = this.slots.length;
    this.rings.count = r;
    this.discs.instanceMatrix.needsUpdate = true;
    this.rings.instanceMatrix.needsUpdate = true;
  }

  private updateLinks(now: number): void {
    const from = this.highlightId ? this.slots.find((s) => s.c.id === this.highlightId) : undefined;
    const to = from ? this.slots.filter((s) => this.neighbourIds.includes(s.c.id)) : [];
    if (!from || to.length === 0) {
      this.links.visible = false;
      return;
    }
    const pts = new Float32Array(to.length * 6);
    to.forEach((s, i) => {
      pts.set([from.cur.x, from.cur.y, from.cur.z, s.cur.x, s.cur.y, s.cur.z], i * 6);
    });
    const attr = this.linkGeo.getAttribute("position") as THREE.BufferAttribute | undefined;
    if (attr && attr.array.length === pts.length) {
      (attr.array as Float32Array).set(pts);
      attr.needsUpdate = true;
    } else {
      this.linkGeo.setAttribute("position", new THREE.BufferAttribute(pts, 3));
    }
    this.linkGeo.computeBoundingSphere();
    this.links.visible = true;
    // Lines fade in once the new disc has mostly landed.
    this.linkMat.opacity = 0.6 * spring((now - this.highlightStart) / 1000 - 0.35, 6);
  }

  private resize(): void {
    const width = Math.max(1, this.host.clientWidth);
    const height = Math.max(1, this.host.clientHeight);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height);
    this.composer.setSize(width, height);
    this.labelRenderer.setSize(width, height);
  }

  // ---- pointer ----

  private pick(clientX: number, clientY: number): number | null {
    if (!this.discs || this.slots.length === 0) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    this.discs.computeBoundingSphere();
    for (const hit of this.raycaster.intersectObject(this.discs, false)) {
      if (hit.instanceId !== undefined && hit.instanceId < this.slots.length && this.slots[hit.instanceId].s > 0.3) return hit.instanceId;
    }
    return null;
  }

  private onPointerDown = (e: PointerEvent) => {
    this.downAt = { x: e.clientX, y: e.clientY };
  };

  private onClick = (e: MouseEvent) => {
    if (Math.hypot(e.clientX - this.downAt.x, e.clientY - this.downAt.y) > 5) return; // that was a drag
    const i = this.pick(e.clientX, e.clientY);
    const c = i === null ? null : this.slots[i].c;
    this.selectedId = c && c.id !== this.selectedId ? c.id : null;
    this.applyColors();
    this.onSelect?.(this.selectedId ? c : null);
  };

  private onPointerMove = (e: PointerEvent) => {
    const now = performance.now();
    if (e.buttons !== 0 || now - this.lastHover < 40) return;
    this.lastHover = now;
    const i = this.pick(e.clientX, e.clientY);
    this.renderer.domElement.style.cursor = i === null ? "grab" : "pointer";
    if (i === null) {
      this.tooltip.style.display = "none";
      return;
    }
    this.showTooltip(this.slots[i].c, e.clientX, e.clientY);
  };

  private onPointerLeave = () => {
    this.tooltip.style.display = "none";
  };

  private showTooltip(c: Case, clientX: number, clientY: number): void {
    const t = this.tooltip;
    t.replaceChildren();
    const head = document.createElement("div");
    head.style.fontWeight = "600";
    head.textContent = `Visit ${shortId(c.id)}, ${c.level.toLowerCase()}, score ${Math.round(c.score)}`;
    const answer = document.createElement("div");
    answer.style.color = caseColor(c);
    answer.textContent = labelWords(c);
    const list = document.createElement("ul");
    Object.assign(list.style, { margin: "4px 0 0", padding: "0 0 0 16px", color: COLORS.text });
    for (const reason of describeCase(c).slice(0, 3)) {
      const li = document.createElement("li");
      li.textContent = reason;
      list.appendChild(li);
    }
    t.append(head, answer, list);
    t.style.display = "block";
    const rect = this.host.getBoundingClientRect();
    const x = Math.min(clientX - rect.left + 14, rect.width - t.offsetWidth - 8);
    const y = Math.min(clientY - rect.top + 14, rect.height - t.offsetHeight - 8);
    t.style.left = `${Math.max(8, x)}px`;
    t.style.top = `${Math.max(8, y)}px`;
  }
}
