// The figure kit: what every company figure shares on top of the vendored
// engine. A figure owns an svg group and draws itself from a frame context;
// it never reads the store, so a pack can add one without touching the scene.

import { circ, poly, prism, r2, rrect, type Camera, type Projector, type Sample, type Vec2 } from "../iso/iso";
import { mk, put, solid, type Solid } from "../iso/stage";
import { slab } from "../iso/slab";

/** What a figure gets each frame. */
export interface Frame {
  C: Camera;
  P: Projector;
  front: (q: Sample) => boolean;
  now: number;
  dt: number;
}

/** What the corners say about whatever is under the pointer. */
export interface Read {
  /** Top right: the figure's name, e.g. "CONTAINER CRANE". */
  name: string;
  /** Bottom left: what the pointer can do here, e.g. "click to hoist". */
  hint: string;
  /** Bottom right: the live read-out, e.g. "box 1 of 6 · hoisted". */
  read: string;
  /** For a person: what they are doing or last did, in words. */
  doing?: string;
  /** "busy" while they work on it, "acc" when your input caused it. */
  tone?: "busy" | "acc" | "";
}

/** A world rectangle on the ground: x0, y0, x1, y1. */
export type Box = [number, number, number, number];

/** Sets an element's class only when it changed: class writes restart the 260ms stroke fade. */
export function cls(el: Element, c: string) {
  if (el.getAttribute("class") !== c) el.setAttribute("class", c);
}

export function attr(el: Element, k: string, v: string | number) {
  const s = String(typeof v === "number" ? r2(v) : v);
  if (el.getAttribute(k) !== s) el.setAttribute(k, s);
}

/*
 * Memo: most of the drawing is still from one frame to the next. Each element
 * remembers the inputs it was last drawn with; the same inputs under the same
 * camera skip the geometry and the DOM write. The scene bumps the epoch
 * whenever the camera moves.
 */
let epoch = 0;
export const bumpEpoch = () => void epoch++;
const drawn = new WeakMap<object, string>();
function same(el: object, key: string): boolean {
  const k = `${epoch}|${key}`;
  if (drawn.get(el) === k) return true;
  drawn.set(el, k);
  return false;
}
const q = (n: number) => Math.round(n * 100);

/** A box-shaped solid: a nearly sharp rounded rectangle standing from z0 to z1. */
export function block(P: Projector, front: Frame["front"], el: Solid, b: Box, z0: number, z1: number, r = 0.4, lip = 0) {
  if (same(el, `b${q(b[0])},${q(b[1])},${q(b[2])},${q(b[3])},${q(z0)},${q(z1)},${r},${lip}`)) return;
  const ring = rrect(b[0], b[1], b[2], b[3], r, 2);
  const inner = lip > 0 ? rrect(b[0] + lip, b[1] + lip, b[2] - lip, b[3] - lip, Math.max(0.2, r - lip), 2) : null;
  put(el, lip > 0 ? slab(P, front, ring, inner, z0, z1) : prism(P, front, ring, null, z0, z1));
}

/** A round post from z0 to z1. */
const POST = new Map<number, Sample[]>();
export function post(P: Projector, front: Frame["front"], el: Solid, x: number, y: number, r: number, z0: number, z1: number) {
  if (same(el, `p${q(x)},${q(y)},${r},${q(z0)},${q(z1)}`)) return;
  let ring = POST.get(r);
  if (!ring) POST.set(r, (ring = circ(r, 20)));
  put(el, prism(P, front, ring.map((q) => ({ ...q, u: q.u + x, v: q.v + y })), null, z0, z1));
}

/** A flat ellipse on a horizontal plane, centred on the projected point: rings under feet, ripples. */
export function flat(el: SVGEllipseElement, C: Camera, q: Vec2, r: number) {
  attr(el, "cx", q[0]);
  attr(el, "cy", q[1]);
  attr(el, "rx", Math.max(0, r * C.S));
  attr(el, "ry", Math.max(0, r * C.S * C.k));
}

/** A ball (in an orthographic view a ball is a circle). */
export function ball(el: SVGEllipseElement, C: Camera, q: Vec2, r: number) {
  attr(el, "cx", q[0]);
  attr(el, "cy", q[1]);
  attr(el, "rx", r * C.S);
  attr(el, "ry", r * C.S);
}

export function line(el: SVGPathElement, a: Vec2, b: Vec2) {
  attr(el, "d", `M${r2(a[0])} ${r2(a[1])}L${r2(b[0])} ${r2(b[1])}`);
}

export function text(parent: Element, c = "lbl"): SVGTextElement {
  return mk("text", { class: c }, parent);
}

export function setText(el: SVGTextElement, s: string, q: Vec2, anchor: "start" | "middle" | "end" = "start") {
  if (el.textContent !== s) el.textContent = s;
  attr(el, "x", q[0]);
  attr(el, "y", q[1]);
  attr(el, "text-anchor", anchor);
}

export { mk, poly, solid, type Solid };

/**
 * A pack prop: a figure placed beside a team's terrace. `dir` turns its local
 * axes (a along, b across) by quarter turns so its long side faces away from
 * the middle of the tile.
 */
export interface Placement {
  x: number;
  y: number;
  dir: 0 | 1 | 2 | 3;
}

/** Local (a, b) to world (x, y) under a placement. */
export function toWorld(at: Placement, a: number, b: number): Vec2 {
  switch (at.dir) {
    case 0: return [at.x + a, at.y + b];
    case 1: return [at.x - b, at.y + a];
    case 2: return [at.x - a, at.y - b];
    default: return [at.x + b, at.y - a];
  }
}

/** A local box to a world box under a placement. */
export function boxWorld(at: Placement, a0: number, b0: number, a1: number, b1: number): Box {
  const p = toWorld(at, a0, b0), q = toWorld(at, a1, b1);
  return [Math.min(p[0], q[0]), Math.min(p[1], q[1]), Math.max(p[0], q[0]), Math.max(p[1], q[1])];
}

export interface PropSpecLike {
  kind: string;
  label?: string;
}

export interface Prop {
  /** World footprint, for depth order, hit test and the plate's size. */
  box: Box;
  height: number;
  draw(f: Frame): boolean;
  /** Something it reacts to happened. */
  trigger(now: number): void;
  read(): Read;
}

export type PropFactory = (g: SVGGElement, at: Placement, spec: PropSpecLike) => Prop;
/** Local footprint of a prop kind before it is placed, so the scene can make room: [along, across]. */
export interface PropKind {
  size: [number, number];
  make: PropFactory;
}

const kinds = new Map<string, PropKind>();

/** Packs register their figures here; an unknown kind falls back to "office". */
export function registerProp(kind: string, def: PropKind) {
  kinds.set(kind, def);
}

export function propKind(kind: string): PropKind | undefined {
  return kinds.get(kind) ?? kinds.get("office");
}
