// The company as one hairline figure. Line art on an isometric grid, painted
// back to front, no lights or textures: state reads as shape and motion.
//
//   terrace height  = workload (wakes today against budget)
//   hover a terrace = it opens into layers: people, load, mood, open threads
//   person          = idle (grey), glancing (ripple), acting (lifts, bright, "…"), away (faint)
//   parcels         = messages in flight; orange when your input started the chain
//   paths           = message traffic between teams, darker with use
//   props           = pack figures (a crane, a stack) that play when their topics come up
//
// Imperative on purpose: one svg, one frame loop that sleeps when nothing
// moves. React only mounts it and draws the corner labels.

import { Cam, fit, hull, proj, facing, type Camera, type Vec2, type Vec3 } from "../iso/iso";
import { spring, stepS, tdone, tset, tval, tween, type Spring, type Tween } from "../iso/motion";
import { disposer, mk, register } from "../iso/stage";
import { inject } from "../iso/styles";
import { EXTERNAL, firstName, type State } from "../store";
import type { Hello, PersonInfo, SimEvent } from "../types";
import { attr, ball, block, bumpEpoch, cls, flat, line, post, propKind, setText, solid, text, toWorld, type Box, type Frame, type Placement, type Prop, type Read, type Solid } from "./kit";
import { buildLayout, SEAT } from "./layout";
import "./props";

const U = 10; // world units per layout unit
const PLATE = 3;
/** Screen pixels kept free at the bottom for the floating composer. */
const COMPOSER_INSET = 200;
/** "Dr. Karin Albers" → "Karin": the name a colleague would use. */
const initials = (name: string) => short(name)[0]! + (name.split(" ").at(-1)?.[0] ?? "");
const short = (name: string) => name.replace(/^(Dr\.|Prof\.)\s+/g, "").split(" ")[0]!;

export interface SceneCallbacks {
  /** What is under the pointer, and where (stage pixels), for the tooltip. */
  onHover(r: Read | null, at: Vec2 | null): void;
  onSelect(person: string | null): void;
  /** The gate to the outside world was clicked: write as someone from outside. */
  onGate(): void;
}

export interface SceneHandle {
  update(s: State): void;
  /** Zoom around the middle; 0 resets to fit. */
  zoom(factor: number): void;
  event(e: SimEvent): void;
  destroy(): void;
}

interface PersonFig {
  info: PersonInfo;
  x: number;
  y: number;
  g: SVGGElement;
  ring: SVGEllipseElement;
  ripple: SVGEllipseElement;
  body: Solid;
  head: SVGEllipseElement;
  dots: SVGEllipseElement[];
  name: SVGTextElement;
  bubble: HTMLDivElement;
  lift: Spring;
  at: Vec2;
}

interface TerraceFig {
  id: string;
  name: string;
  box: Box;
  g: SVGGElement;
  body: Solid;
  label: SVGTextElement;
  people: PersonFig[];
  plates: Array<{ g: SVGGElement; el: Solid; marks: SVGGElement; text: SVGTextElement; lead: SVGPathElement }>;
  h: Spring;
  open: Tween;
  pinned: boolean;
  /** People back to front; fixed, since the camera never turns. */
  sorted?: PersonFig[];
}

interface PropFig {
  prop: Prop;
  g: SVGGElement;
  reacts: Set<string>;
  near?: string;
}

type Target = { kind: "terrace" | "person" | "prop" | "gate"; id: string } | null;

const LAYERS = ["people", "load", "mood", "open"] as const;
const LAYER_NAMES = ["People in", "Workload", "Mood", "Open threads"];

export function createScene(stage: HTMLElement, hello: Hello, cb: SceneCallbacks): SceneHandle {
  const bag = disposer();
  inject(document);
  stage.setAttribute("data-hairline", "company");
  const svg = mk("svg", { "aria-hidden": "true" });
  stage.appendChild(svg);
  bag.add(() => svg.remove());

  let state: State | null = null;
  const layout = buildLayout(hello.teams, hello.people);

  /* ---------- the ground: an isometric line grid that fades out, no plate ---------- */
  const defs = mk("defs", {}, svg);
  const fade = mk("radialGradient", { id: "world-fade" }, defs);
  mk("stop", { offset: "0.55", "stop-color": "#fff", "stop-opacity": "1" }, fade);
  mk("stop", { offset: "1", "stop-color": "#fff", "stop-opacity": "0" }, fade);
  const mask = mk("mask", { id: "world-mask", maskUnits: "userSpaceOnUse" }, defs);
  const maskRect = mk("rect", { fill: "url(#world-fade)" }, mask);
  const lPlate = mk("g", { class: "grid", mask: "url(#world-mask)" }, svg);
  const gridMinor = mk("path", { class: "nf grid-minor" }, lPlate);
  const gridMajor = mk("path", { class: "nf grid-major" }, lPlate);
  let gridEpoch = -1;
  // what each person is doing, as small cards above their heads (HTML, so text wraps and stays crisp)
  const bubbles = document.createElement("div");
  bubbles.className = "bubbles";
  stage.appendChild(bubbles);
  bag.add(() => bubbles.remove());
  const lPaths = mk("g", {}, svg);
  const lFront = mk("g", {}, svg);
  const lThings = mk("g", {}, svg);
  const lParcels = mk("g", {}, svg);
  // names sit above everything, so a nearer terrace never covers the one behind's label
  const lLabels = mk("g", {}, svg);

  /* ---------- terraces and people ---------- */
  const terraces: TerraceFig[] = [];
  const persons = new Map<string, PersonFig>();
  for (const t of hello.teams) {
    const L = layout.terraces[t.id]!;
    const box: Box = [(L.x - L.w / 2) * U, (L.z - L.d / 2) * U, (L.x + L.w / 2) * U, (L.z + L.d / 2) * U];
    const g = mk("g", {}, lThings);
    const body = solid(g);
    const label = text(lLabels, "lbl");
    const people: PersonFig[] = [];
    for (const id of L.members) {
      const info = hello.people.find((p) => p.id === id)!;
      const s = layout.seats[id]!;
      const pg = mk("g", { class: "person" }, g);
      const fig: PersonFig = {
        info,
        x: s.x * U,
        y: s.z * U,
        g: pg,
        ring: mk("ellipse", { class: "nf lo" }, pg),
        ripple: mk("ellipse", { class: "nf hi" }, pg),
        body: solid(pg),
        head: mk("ellipse", {}, pg),
        dots: [0, 1, 2].map(() => mk("ellipse", { class: "dot" }, pg)),
        name: text(pg, "lbl name"),
        bubble: Object.assign(bubbles.appendChild(document.createElement("div")), { className: "bubble", hidden: true }),
        lift: spring(0, { k: 140, c: 16 }),
        at: [0, 0],
      };
      people.push(fig);
      persons.set(id, fig);
    }
    const plates = LAYERS.map((k) => {
      const pg = mk("g", { class: "layer", "data-layer": k }, g);
      return { g: pg, el: solid(pg), marks: mk("g", {}, pg), lead: mk("path", { class: "nf lo" }, pg), text: text(pg, "lbl layer") };
    });
    terraces.push({ id: t.id, name: t.name, box, g, body, label, people, plates, h: spring(3, { k: 60, c: 14 }), open: tween(0, 700), pinned: false });
  }

  /* ---------- props from the pack, beside their team ---------- */
  const props: PropFig[] = [];
  for (const spec of [] as NonNullable<Hello["scene"]>["props"]) { // ponytail: pack props (crane, stack…) are off; the world shows only people and teams
    const kind = propKind(spec.kind);
    if (!kind) continue;
    const t = (spec.near && terraces.find((x) => x.id === spec.near)) || terraces[0]!;
    const cx = (t.box[0] + t.box[2]) / 2, cy = (t.box[1] + t.box[3]) / 2;
    // face away from the middle, snapped to a quarter turn
    const ang = Math.atan2(cy, cx || 0.001);
    const dir = (((Math.round(ang / (Math.PI / 2)) % 4) + 4) % 4) as Placement["dir"];
    const out: Vec2 = [[1, 0], [0, 1], [-1, 0], [0, -1]][dir] as Vec2;
    const side: Vec2 = [-out[1], out[0]];
    const half = Math.abs(out[0]) ? (t.box[2] - t.box[0]) / 2 : (t.box[3] - t.box[1]) / 2;
    // slide along the terrace's outer side until the footprint is clear of everything placed so far
    const clear = (bx: Box) =>
      [...terraces.map((x) => x.box), ...props.map((p) => p.prop.box)].every(
        (o) => bx[2] + 6 < o[0] || bx[0] - 6 > o[2] || bx[3] + 6 < o[1] || bx[1] - 6 > o[3],
      );
    const footprint = (at: Placement): Box => {
      const ends = [toWorld(at, 0, -kind.size[1] / 2), toWorld(at, kind.size[0], kind.size[1] / 2)];
      return [Math.min(ends[0]![0], ends[1]![0]), Math.min(ends[0]![1], ends[1]![1]), Math.max(ends[0]![0], ends[1]![0]), Math.max(ends[0]![1], ends[1]![1])];
    };
    let at: Placement = { x: cx + out[0] * (half + 8), y: cy + out[1] * (half + 8), dir };
    for (let i = 0; i < 40; i++) {
      const shift = (i % 2 ? 1 : -1) * Math.ceil(i / 2) * 6;
      const push = Math.floor(i / 12) * 14;
      const cand: Placement = { x: cx + out[0] * (half + 8 + push) + side[0] * shift, y: cy + out[1] * (half + 8 + push) + side[1] * shift, dir };
      if (clear(footprint(cand))) { at = cand; break; }
    }
    const g = mk("g", { class: "prop" }, lThings);
    props.push({ prop: kind.make(g, at, spec), g, reacts: new Set(spec.reacts_to), near: spec.near });
  }

  /* ---------- the door to the outside world: a wall with a real door in it ---------- */
  const gateAt: Vec2 = [layout.gate.x * U, layout.gate.z * U];
  const gateG = mk("g", {}, lThings);
  // painted back to front: the leaf (it swings out, away from the company), the far wall, the lintel, the near wall
  const gate = { leaf: solid(gateG), walls: [solid(gateG), solid(gateG)], lintel: solid(gateG), knob: mk("ellipse", { class: "dot" }, gateG), label: text(lLabels, "lbl") };
  const DOOR_H = 16, WALL_H = 20, DOOR_W = 5.5, WALL_W = 14;
  /** The door's footprint, for hit tests and label placement. */
  const doorBox = (): Box => [gateAt[0] - 1, gateAt[1] - WALL_W, gateAt[0] + 1, gateAt[1] + WALL_W];

  /* ---------- the plate's extent ---------- */
  const boxes = [...terraces.map((t) => t.box), ...props.map((p) => p.prop.box), [gateAt[0] - 6, gateAt[1] - 6, gateAt[0] + 6, gateAt[1] + 6] as Box];
  const M = 10;
  const ext: Box = [
    Math.min(...boxes.map((b) => b[0])) - M,
    Math.min(...boxes.map((b) => b[1])) - M,
    Math.max(...boxes.map((b) => b[2])) + M,
    Math.max(...boxes.map((b) => b[3])) + M,
  ];

  /* ---------- camera: fixed 2:1 view, wheel zooms, drag pans ---------- */
  const C: Camera = Cam(45, 0.5, 1);
  let W = 800, H = 600, zoom = 1, pan: Vec2 = [0, 0];
  let P = proj(C), front = facing(C);
  const frame = () => {
    C.S = 1;
    const pts: Vec3[] = [];
    // fit what is drawn: the plate, the terraces at full height, each prop at its own height
    for (const x of [ext[0], ext[2]]) for (const y of [ext[1], ext[3]]) pts.push([x, y, -PLATE], [x, y, 0]);
    for (const t of terraces) for (const x of [t.box[0], t.box[2]]) for (const y of [t.box[1], t.box[3]]) pts.push([x, y, 30]);
    for (const p of props) for (const x of [p.prop.box[0], p.prop.box[2]]) for (const y of [p.prop.box[1], p.prop.box[3]]) pts.push([x, y, p.prop.height]);
    fit(C, pts, 0, 0);
    const Pp = proj(C), xs = pts.map((p) => Pp(...p));
    const bw = Math.max(...xs.map((q) => q[0])) - Math.min(...xs.map((q) => q[0]));
    const bh = Math.max(...xs.map((q) => q[1])) - Math.min(...xs.map((q) => q[1]));
    const h = Math.max(120, H - COMPOSER_INSET);
    C.S = Math.min((W - 120) / bw, (h - 48) / bh) * zoom; // side room for team names
    fit(C, pts, W / 2 + 40 + pan[0], h / 2 + pan[1]); // ponytail: nudged right, the gate and its long labels sit on the left
    P = proj(C);
    front = facing(C);
    bumpEpoch();
    cameraEpoch++;
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  };
  const ro = new ResizeObserver(() => {
    const r = stage.getBoundingClientRect();
    if (r.width < 10 || r.height < 10) return;
    W = r.width;
    H = r.height;
    frame();
    loop.wake();
  });
  ro.observe(stage);
  bag.add(() => ro.disconnect());

  /* ---------- live paths and parcels ---------- */
  const paths = new Map<string, SVGPathElement>();
  const parcels = new Map<string, Solid>();
  const fronts = new Map<string, SVGPathElement>();
  const nearness = (x: number, y: number) => x * Math.sin(C.az) + y * Math.cos(C.az);

  function stats(t: TerraceFig) {
    const live = t.people.map((p) => state?.people[p.info.id]).filter(Boolean);
    const n = Math.max(1, live.length);
    return {
      present: live.filter((p) => !p!.absent).length,
      size: t.people.length,
      load: Math.min(1, live.reduce((a, p) => a + p!.wakesToday / Math.max(1, p!.budget), 0) / n),
      mood: live.reduce((a, p) => a + p!.mood, 0) / n,
      open: live.reduce((a, p) => a + p!.unread + p!.digest, 0),
    };
  }

  const seatTop = (id: string): Vec3 => {
    if (id === EXTERNAL) return [gateAt[0] - 6, gateAt[1], 8];
    const p = persons.get(id);
    if (!p) return [0, 0, 10];
    const t = terraces.find((x) => x.people.includes(p))!;
    return [p.x, p.y, t.h.x + 10];
  };
  const centre = (id: string): Vec2 => {
    if (id === "outside") return gateAt;
    const t = terraces.find((x) => x.id === id);
    return t ? [(t.box[0] + t.box[2]) / 2, (t.box[1] + t.box[3]) / 2] : [0, 0];
  };

  /* ---------- hover and selection ---------- */
  let hover: Target = null;
  let pointerAt: Vec2 | null = null;
  const shapes = new Map<string, Vec2[]>(); // screen hulls for the hit test, nearest first
  const order: string[] = [];

  function readOf(t: Target): Read | null {
    if (!t) return null;
    if (t.kind === "person") {
      const p = persons.get(t.id)!;
      const a = state?.activity[t.id];
      const live = state?.people[t.id];
      const now = performance.now();
      const busy = !!a && a.until > now;
      const last = state?.doing[t.id];
      const doing = live?.absent
        ? `Away: ${live.absent}`
        : busy && a!.text
          ? a!.text
          : busy
            ? a!.kind === "act" ? "Working on something right now" : "Glancing at something new"
            : last
              ? `Last: ${last.text}`
              : "At their desk, nothing on their plate";
      const team = hello.teams.find((x) => x.id === p.info.team)?.name;
      const mood = live ? (live.mood > 0.66 ? "good mood" : live.mood < 0.33 ? "low mood" : "steady mood") : "";
      return {
        name: p.info.name,
        read: [p.info.title, team, mood].filter(Boolean).join(" · "),
        doing,
        tone: busy ? (a!.orange ? "acc" : "busy") : "",
        hint: `Click to chat with ${short(p.info.name)}`,
      };
    }
    if (t.kind === "terrace") {
      const tr = terraces.find((x) => x.id === t.id)!;
      const s = stats(tr);
      return {
        name: tr.name,
        hint: tr.pinned ? "Click to fold it back" : "Click to keep it open",
        read: `${s.present} of ${s.size} in, workload ${Math.round(s.load * 100)}%, ${s.open} open thread${s.open === 1 ? "" : "s"}`,
      };
    }
    if (t.kind === "prop") return props[Number(t.id)]!.prop.read();
    const n = Object.entries(state?.traffic ?? {}).filter(([k]) => k.includes("outside")).reduce((a, [, v]) => a + v, 0);
    return { name: "Outside world", hint: "Click to write an email from outside", read: `${n} message${n === 1 ? "" : "s"} in and out so far` };
  }

  let lastRead = "";
  let lastAt = "";
  /** Tells the tooltip only when its text or the pointer changed: it measures itself, which costs a layout. */
  function say() {
    const r = readOf(hover);
    const key = r ? `${r.name}|${r.read}|${r.hint}` : "";
    const at = r && pointerAt ? `${pointerAt[0]},${pointerAt[1]}` : "";
    if (key === lastRead && at === lastAt) return;
    lastRead = key;
    lastAt = at;
    cb.onHover(r, r ? pointerAt : null);
  }

  const inside = (q: Vec2, poly: Vec2[]) => {
    let c = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [xi, yi] = poly[i]!, [xj, yj] = poly[j]!;
      if (yi > q[1] !== yj > q[1] && q[0] < ((xj - xi) * (q[1] - yi)) / (yj - yi) + xi) c = !c;
    }
    return c;
  };

  function hit(q: Vec2): Target {
    // people first: they are small and sit on top
    let best: Target = null, bd = Math.max(16, C.S * 9);
    for (const p of persons.values()) {
      if (p.g.style.opacity === "0") continue;
      // distance to the segment from the name (below) to the head (above)
      const top = p.at[1] - 14, bottom = p.at[1] + 16;
      const dy = q[1] < top ? top - q[1] : q[1] > bottom ? q[1] - bottom : 0;
      const d = Math.hypot(q[0] - p.at[0], dy);
      if (d < bd) { bd = d; best = { kind: "person", id: p.info.id }; }
    }
    if (best) return best;
    for (const key of order) {
      const poly = shapes.get(key);
      if (poly && inside(q, poly)) {
        const [kind, id] = key.split(":") as [Target extends null ? never : NonNullable<Target>["kind"], string];
        return { kind, id };
      }
    }
    return null;
  }

  const hullOf = (b: Box, z0: number, z1: number, grow = 0): Vec2[] => {
    const pts: Vec2[] = [];
    for (const x of [b[0] - grow, b[2] + grow]) for (const y of [b[1] - grow, b[3] + grow]) pts.push(P(x, y, z0), P(x, y, z1));
    return hull(pts);
  };

  /* ---------- pointer: hover, click, wheel zoom, drag pan ---------- */
  const pt = (e: PointerEvent | WheelEvent): Vec2 => {
    const r = stage.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };
  let drag: { start: Vec2; pan: Vec2; moved: boolean } | null = null;
  bag.on(stage, "pointerdown", (e) => {
    drag = { start: pt(e), pan: [...pan] as Vec2, moved: false };
  });
  bag.on(stage, "pointermove", (e) => {
    const q = pt(e);
    pointerAt = q;
    if (drag && e.buttons) {
      const dx = q[0] - drag.start[0], dy = q[1] - drag.start[1];
      if (drag.moved || Math.hypot(dx, dy) > 4) {
        drag.moved = true;
        stage.style.cursor = "grabbing";
        pan = [drag.pan[0] + dx, drag.pan[1] + dy];
        frame();
        loop.wake();
        return;
      }
    }
    setHover(hit(q));
  });
  bag.on(stage, "pointerup", (e) => {
    const was = drag;
    drag = null;
    stage.style.cursor = "";
    if (was?.moved) return;
    const t = hit(pt(e));
    if (!t) {
      cb.onSelect(null);
      for (const tr of terraces) if (tr.pinned) { tr.pinned = false; tset(tr.open, 0, performance.now(), 0); }
    } else if (t.kind === "person") cb.onSelect(t.id);
    else if (t.kind === "prop") props[Number(t.id)]!.prop.trigger(performance.now());
    else if (t.kind === "gate") cb.onGate();
    else if (t.kind === "terrace") {
      const tr = terraces.find((x) => x.id === t.id)!;
      tr.pinned = !tr.pinned;
      tset(tr.open, tr.pinned ? 1 : hover?.id === tr.id ? 1 : 0, performance.now(), 0);
    }
    lastRead = "";
    say();
    loop.wake();
  });
  bag.on(stage, "pointerleave", () => {
    pointerAt = null;
    drag = null;
    setHover(null);
  });
  bag.on(
    stage,
    "wheel",
    (e) => {
      e.preventDefault();
      const q = pt(e);
      const before = zoom;
      zoom = Math.min(3.5, Math.max(0.6, zoom * Math.exp(-e.deltaY * 0.0015)));
      // keep the point under the cursor still
      const k = zoom / before;
      pan = [(pan[0] + W / 2 - q[0]) * k + q[0] - W / 2, (pan[1] + H / 2 - q[1]) * k + q[1] - H / 2];
      frame();
      loop.wake();
    },
    { passive: false },
  );
  bag.on(stage, "dblclick", () => {
    zoom = 1;
    pan = [0, 0];
    frame();
    loop.wake();
  });

  function setHover(t: Target) {
    stage.style.cursor = t ? "pointer" : "";
    const now = performance.now();
    const prev = hover;
    hover = t;
    for (const tr of terraces) {
      const want = tr.pinned || (t?.kind === "terrace" && t.id === tr.id) ? 1 : 0;
      if (tr.open.to !== want) tset(tr.open, want, now, want ? 0 : 120);
    }
    if (prev?.kind !== t?.kind || prev?.id !== t?.id) loop.wake();
    say();
  }

  /* ---------- names: placed once per camera, where they cover nothing ---------- */
  let cameraEpoch = 0, labelEpoch = -1;
  type Rect = [number, number, number, number];
  const overlaps = (a: Rect, b: Rect) => a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
  const textW = (s: string) => s.length * 6.4 + 4;
  function placeLabels() {
    labelEpoch = cameraEpoch;
    // what a label must not cover: every terrace with its people standing, every prop, the gate
    const solids: Rect[] = [];
    const rectOf = (pts: Vec2[]): Rect => [Math.min(...pts.map((q) => q[0])), Math.min(...pts.map((q) => q[1])), Math.max(...pts.map((q) => q[0])), Math.max(...pts.map((q) => q[1]))];
    for (const t of terraces) solids.push(rectOf(hullOf(t.box, 0, 34)));
    for (const p of props) solids.push(rectOf(hullOf(p.prop.box, 0, p.prop.height)));
    const [gx, gy] = gateAt;
    solids.push(rectOf(hullOf(doorBox(), 0, WALL_H)));
    const taken: Rect[] = [];
    const place = (el: SVGTextElement, name: string, box: Box, own: number) => {
      const [x0, y0, x1, y1] = box;
      const w = textW(name), h = 14;
      const front = P(x1, y1, 0), left = P(x0, y1, 0), right = P(x1, y0, 0), back = P(x0, y0, 0);
      const mid = P((x0 + x1) / 2, (y0 + y1) / 2, 0);
      // below the front corner, then off either side, then above the back
      const tries: Array<{ at: Vec2; anchor: "start" | "middle" | "end"; r: Rect }> = [
        { at: [front[0], front[1] + 14], anchor: "middle", r: [front[0] - w / 2, front[1] + 3, front[0] + w / 2, front[1] + 3 + h] },
        { at: [left[0] - 6, left[1] + 4], anchor: "end", r: [left[0] - 6 - w, left[1] - 7, left[0] - 6, left[1] + 7] },
        { at: [right[0] + 6, right[1] + 4], anchor: "start", r: [right[0] + 6, right[1] - 7, right[0] + 6 + w, right[1] + 7] },
        { at: [mid[0], back[1] - 40], anchor: "middle", r: [mid[0] - w / 2, back[1] - 51, mid[0] + w / 2, back[1] - 37] },
      ];
      const score = (r: Rect) => solids.filter((s2, i) => i !== own && overlaps(r, s2)).length * 2 + taken.filter((t) => overlaps(r, t)).length * 3;
      let best = tries[0]!, bs = Infinity;
      for (const t of tries) {
        const sc = score(t.r);
        if (sc < bs) { bs = sc; best = t; }
        if (sc === 0) break;
      }
      taken.push(best.r);
      setText(el, name, best.at, best.anchor);
    };
    terraces.forEach((t, i) => place(t.label, t.name, t.box, i));
    place(gate.label, "Outside world", doorBox(), solids.length - 1);
  }

  /* ---------- the grid ---------- */
  function drawGrid() {
    gridEpoch = cameraEpoch;
    const step = Number(getComputedStyle(stage).getPropertyValue("--world-grid-step")) || 10;
    const pad = 6 * step;
    const x0 = Math.floor((ext[0] - pad) / step) * step, x1 = Math.ceil((ext[2] + pad) / step) * step;
    const y0 = Math.floor((ext[1] - pad) / step) * step, y1 = Math.ceil((ext[3] + pad) / step) * step;
    let minor = "", major = "";
    const seg = (a: Vec2, b: Vec2) => `M${a[0].toFixed(1)} ${a[1].toFixed(1)}L${b[0].toFixed(1)} ${b[1].toFixed(1)}`;
    for (let x = x0; x <= x1; x += step) {
      const d = seg(P(x, y0, 0), P(x, y1, 0));
      if (Math.round(x / step) % 5 === 0) major += d; else minor += d;
    }
    for (let y = y0; y <= y1; y += step) {
      const d = seg(P(x0, y, 0), P(x1, y, 0));
      if (Math.round(y / step) % 5 === 0) major += d; else minor += d;
    }
    attr(gridMinor, "d", minor);
    attr(gridMajor, "d", major);
    // the fade: an ellipse around the company, gone by the grid's edge
    const corners = [P(x0, y0, 0), P(x1, y0, 0), P(x0, y1, 0), P(x1, y1, 0)];
    const xs = corners.map((q) => q[0]), ys = corners.map((q) => q[1]);
    const bx = Math.min(...xs), by = Math.min(...ys);
    attr(maskRect, "x", bx);
    attr(maskRect, "y", by);
    attr(maskRect, "width", Math.max(...xs) - bx);
    attr(maskRect, "height", Math.max(...ys) - by);
  }

  /* ---------- drawing ---------- */
  function drawTerrace(tr: TerraceFig, f: Frame, sel: string | null): boolean {
    const s = stats(tr);
    let moving = false;
    if (tr.h.x === 3 && !state) tr.h.x = 3;
    const target = 2 + s.load * 9;
    if (Math.abs(target - (tr.h as Spring & { goal?: number }).x) > 0.01 || tr.h.v !== 0) {
      // spring towards the target: stepS settles at 0, so step the offset
      const off = { ...tr.h, x: tr.h.x - target };
      moving = stepS(off, f.dt) || moving;
      tr.h.x = off.x + target;
      tr.h.v = off.v;
    }
    const h = tr.h.x;
    const [x0, y0, x1, y1] = tr.box;
    block(f.P, f.front, tr.body, tr.box, 0, h, 2.2, 1.1);

    // layers
    const open = tval(tr.open, f.now);
    if (!tdone(tr.open, f.now)) moving = true;
    tr.plates.forEach((pl, i) => {
      const on = open > 0.015;
      pl.g.style.display = on ? "" : "none";
      if (!on) return;
      pl.g.style.opacity = String(Math.min(1, open * 1.6));
      const z = h + open * (10 + i * 12);
      block(f.P, f.front, pl.el, [x0 + 1, y0 + 1, x1 - 1, y1 - 1], z, z + 1.4, 2, 0.9);
      const lid = z + 1.4;
      layerMarks(tr, pl.marks, LAYERS[i]!, f, lid, s);
      const a = f.P(x1 - 1, y0 + 1, z + 0.7);
      const b: Vec2 = [a[0] + 18, a[1]];
      line(pl.lead, a, b);
      const v =
        i === 0 ? `${s.present}/${s.size}` : i === 1 ? `${Math.round(s.load * 100)}%` : i === 2 ? s.mood.toFixed(2) : String(s.open);
      setText(pl.text, `${LAYER_NAMES[i]} ${v}`, [b[0] + 4, b[1] + 4]);
    });

    // people, faded out while the layers are open (their dots are on the people layer)
    const now = f.now;
    // first names when neighbours are far enough apart on screen, initials when zoomed out
    const roomy = f.C.S * SEAT * U * 0.71 > 44;
    const sorted = tr.sorted ?? (tr.sorted = [...tr.people].sort((a, b) => nearness(a.x, a.y) - nearness(b.x, b.y)));
    for (const p of sorted) {
      const live = state?.people[p.info.id];
      const act = state?.activity[p.info.id];
      const acting = !!act && act.until > now && act.kind === "act";
      const glancing = !!act && act.until > now && act.kind === "glance";
      const away = !!live?.absent;
      const selected = sel === p.info.id;
      const hovered = hover?.kind === "person" && hover.id === p.info.id;
      const goal = acting ? 2.6 + Math.sin(now / 170) * 0.5 : 0;
      const off = { ...p.lift, x: p.lift.x - goal };
      if (stepS(off, f.dt) || acting || glancing) moving = true;
      p.lift.x = off.x + goal;
      p.lift.v = off.v;
      const z = h + Math.max(0, p.lift.x);
      p.g.style.opacity = String((1 - open) * (away ? 0.45 : 1));
      const bright = acting ? (act!.orange ? "sil acc" : "sil hi") : selected || hovered ? "sil hi" : away ? "sil lo dash" : "sil";
      post(f.P, f.front, p.body, p.x, p.y, 2.6, z, z + 7.5);
      cls(p.body.sil, bright);
      const hq = f.P(p.x, p.y, z + 10.6);
      ball(p.head, f.C, hq, 2.5);
      cls(p.head, bright.replace("sil", "").trim() || "sil");
      p.at = f.P(p.x, p.y, z + 6);
      flat(p.ring, f.C, f.P(p.x, p.y, h), selected ? 4.6 : 0);
      cls(p.ring, selected ? "nf hi" : "nf lo");
      if (glancing) {
        const k = 1 - (act!.until - now) / 1400;
        flat(p.ripple, f.C, f.P(p.x, p.y, h), 3 + k * 7);
        p.ripple.style.opacity = String(Math.max(0, 1 - k));
      } else p.ripple.style.opacity = "0";
      p.dots.forEach((d, j) => {
        const show = acting;
        d.style.display = show ? "" : "none";
        if (!show) return;
        ball(d, f.C, [hq[0] - 3.2 + j * 3.2, hq[1] - 7], 0.42);
        d.style.opacity = String(0.35 + 0.65 * Math.max(0, Math.sin(now / 220 - j * 0.9)));
        cls(d, act!.orange ? "dot acc" : "dot");
      });
      // everyone has a name: first name normally, full name when picked or pointed at
      p.name.style.display = open > 0.3 ? "none" : "";
      p.name.style.opacity = away ? "0.5" : "1";
      setText(p.name, selected || hovered ? p.info.name : roomy ? short(p.info.name) : initials(p.info.name), [p.at[0], f.P(p.x, p.y, h)[1] + 11], "middle");
      cls(p.name, selected || hovered ? "lbl name on" : "lbl name");
      // the card above their head: only while they work on something, or when you picked them
      const said = acting && act!.text ? act!.text : acting ? state?.doing[p.info.id]?.text ?? "working…" : selected ? state?.doing[p.info.id]?.text ?? "" : "";
      const showBubble = !!said && open < 0.3;
      if (p.bubble.hidden === showBubble) p.bubble.hidden = !showBubble;
      if (showBubble) {
        const label = acting ? "" : "Last: ";
        if (p.bubble.dataset.t !== label + said) {
          p.bubble.dataset.t = label + said;
          p.bubble.textContent = label + said;
        }
        p.bubble.classList.toggle("acc", !!act?.orange && acting);
        p.bubble.style.transform = `translate(${Math.round(hq[0])}px, ${Math.round(hq[1] - 8)}px) translate(-50%, -100%)`;
      }
    }
    return moving;
  }

  function layerMarks(tr: TerraceFig, g: SVGGElement, kind: (typeof LAYERS)[number], f: Frame, z: number, s: ReturnType<typeof stats>) {
    const [x0, y0, x1, y1] = tr.box;
    if (kind === "people") {
      while (g.children.length < tr.people.length) mk("ellipse", {}, g);
      tr.people.forEach((p, i) => {
        const el = g.children[i] as SVGEllipseElement;
        flat(el, f.C, f.P(p.x, p.y, z), 2.2);
        const live = state?.people[p.info.id];
        const act = state?.activity[p.info.id];
        const acting = !!act && act.until > f.now && act.kind === "act";
        cls(el, live?.absent ? "dot off" : acting ? (act!.orange ? "dot acc" : "dot") : "dot m");
      });
      return;
    }
    if (kind === "load" || kind === "mood") {
      while (g.children.length < 2) mk("path", {}, g);
      const v = kind === "load" ? s.load : Math.max(0, Math.min(1, s.mood));
      const ya = y1 - 7, yb = y1 - 4, xa = x0 + 4, xb = x1 - 4;
      const quad = (xe: number) => `M${[f.P(xa, ya, z), f.P(xe, ya, z), f.P(xe, yb, z), f.P(xa, yb, z)].map((q) => q.join(" ")).join("L")}Z`;
      attr(g.children[0]!, "d", quad(xb));
      cls(g.children[0]!, "nf lo dash");
      attr(g.children[1]!, "d", quad(xa + (xb - xa) * Math.max(0.02, v)));
      cls(g.children[1]!, "nf hi");
      return;
    }
    // open threads: little boxes in a row
    const n = Math.min(10, s.open);
    while (g.children.length < 10) solid(g);
    for (let i = 0; i < 10; i++) {
      const el = g.children[i] as SVGGElement;
      el.style.display = i < n ? "" : "none";
      if (i >= n) continue;
      const bx = x0 + 4 + i * 4.2;
      if (bx + 3 > x1 - 3) { el.style.display = "none"; continue; }
      const sil = el.children[0] as SVGPathElement, cr = el.children[1] as SVGPathElement;
      block(f.P, f.front, { g: el, sil, cr }, [bx, y1 - 8, bx + 3, y1 - 5], z, z + 1.8, 0.3);
      cls(sil, "sil hi");
    }
  }

  function draw(dt: number, now: number): boolean {
    if (!state) return false;
    const f: Frame = { C, P, front, now, dt };
    let moving = false;
    const sel = state.selected;

    if (gridEpoch !== cameraEpoch) drawGrid();

    // traffic paths
    for (const [k, n] of Object.entries(state.traffic)) {
      let el = paths.get(k);
      if (!el) paths.set(k, (el = mk("path", { class: "nf" }, lPaths)));
      const [a, b] = k.split("|") as [string, string];
      line(el, P(...centre(a), 0), P(...centre(b), 0));
      cls(el, n >= 6 ? "nf sil" : n >= 3 ? "nf" : "nf lo");
      el.style.strokeWidth = String(Math.min(3, 0.9 + Math.log2(1 + n) * 0.45));
    }

    // depth order: things nearer the eye are painted later; an open terrace goes last
    const things: Array<{ g: Element; key: number; id: string }> = [
      ...terraces.map((t) => ({
        g: t.g as Element,
        key: tval(t.open, now) > 0.015 ? 1e9 : nearness((t.box[0] + t.box[2]) / 2, (t.box[1] + t.box[3]) / 2),
        id: `terrace:${t.id}`,
      })),
      ...props.map((p, i) => ({ g: p.g as Element, key: nearness((p.prop.box[0] + p.prop.box[2]) / 2, (p.prop.box[1] + p.prop.box[3]) / 2), id: `prop:${i}` })),
      { g: gateG as Element, key: nearness(...gateAt), id: "gate:outside" },
    ];
    things.sort((a, b) => a.key - b.key);
    things.forEach((t, i) => {
      if (lThings.children[i] !== t.g) lThings.insertBefore(t.g, lThings.children[i] ?? null);
    });

    for (const t of terraces) moving = drawTerrace(t, f, sel) || moving;
    for (const p of props) moving = p.prop.draw(f) || moving;

    // the door: open while a message goes in or out, shut otherwise
    const [gx, gy] = gateAt;
    const through = state.parcels.some((p) => (p.from === EXTERNAL || p.to === EXTERNAL) && now - p.start < p.duration);
    block(P, front, gate.walls[0]!, [gx - 1, gy - WALL_W, gx + 1, gy - DOOR_W], 0, WALL_H, 0.3);
    block(P, front, gate.lintel, [gx - 1, gy - DOOR_W, gx + 1, gy + DOOR_W], DOOR_H, WALL_H, 0.3);
    block(P, front, gate.walls[1]!, [gx - 1, gy + DOOR_W, gx + 1, gy + WALL_W], 0, WALL_H, 0.3);
    // the leaf hinges at the far jamb: shut it fills the doorway, open it stands out at a right angle
    const leaf: Box = through ? [gx - 1 - DOOR_W * 2 + 0.6, gy - DOOR_W, gx - 1, gy - DOOR_W + 0.6] : [gx - 0.3, gy - DOOR_W, gx + 0.3, gy + DOOR_W];
    block(P, front, gate.leaf, leaf, 0, DOOR_H - 0.3, 0.2);
    const knobAt = through ? P(gx - 1 - DOOR_W * 2 + 2, gy - DOOR_W + 0.3, 8) : P(gx + 0.3, gy + DOOR_W - 1.6, 8);
    ball(gate.knob, C, knobAt, 0.6);
    if (through) moving = true;
    if (labelEpoch !== cameraEpoch) placeLabels();
    const gateHot = hover?.kind === "gate";
    for (const s of [...gate.walls, gate.lintel, gate.leaf]) cls(s.sil, gateHot || through ? "sil hi" : "sil");

    // hit shapes, nearest first
    order.length = 0;
    shapes.clear();
    for (const t of [...things].reverse()) {
      const [kind, id] = t.id.split(":") as [string, string];
      if (kind === "terrace") {
        const tr = terraces.find((x) => x.id === id)!;
        const open = tval(tr.open, now);
        const top = tr.h.x + open * (10 + 3 * 12) + 1.4;
        const poly = hullOf(tr.box, 0, top);
        if (open > 0.5) {
          // the labels on the right belong to the open terrace too
          const r = Math.max(...poly.map((q) => q[0]));
          poly.push([r + 110, Math.min(...poly.map((q) => q[1]))], [r + 110, Math.max(...poly.map((q) => q[1]))]);
        }
        shapes.set(t.id, hull(poly));
      } else if (kind === "prop") {
        const p = props[Number(id)]!;
        shapes.set(t.id, hullOf(p.prop.box, 0, p.prop.height));
      } else shapes.set(t.id, hullOf(doorBox(), 0, WALL_H));
      order.push(t.id);
    }

    // parcels in flight
    const alive = new Set<string>();
    for (const p of state.parcels) {
      const k = (now - p.start) / p.duration;
      if (k < 0 || k >= 1) continue;
      alive.add(p.id);
      let el = parcels.get(p.id);
      if (!el) parcels.set(p.id, (el = solid(lParcels)));
      const a = seatTop(p.from), b = seatTop(p.to);
      const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
      const x = a[0] + (b[0] - a[0]) * e, y = a[1] + (b[1] - a[1]) * e;
      const z = a[2] + (b[2] - a[2]) * e + Math.sin(Math.PI * e) * (14 + Math.hypot(b[0] - a[0], b[1] - a[1]) * 0.12);
      block(P, front, el, [x - 1.6, y - 1.6, x + 1.6, y + 1.6], z, z + 2.2, 0.3);
      cls(el.sil, p.orange ? "sil acc" : "sil hi");
      moving = true;
    }
    for (const [id, el] of parcels) if (!alive.has(id)) { el.g.remove(); parcels.delete(id); }

    // fronts: a dashed curtain sweeping the plate when news reaches everyone
    const liveFronts = new Set<string>();
    for (const fr of state.fronts) {
      const k = (now - fr.start) / 3500;
      if (k < 0 || k >= 1) continue;
      liveFronts.add(fr.id);
      let el = fronts.get(fr.id);
      if (!el) fronts.set(fr.id, (el = mk("path", { class: "nf acc" }, lFront)));
      const x = ext[0] + (ext[2] - ext[0]) * k;
      const a0 = P(x, ext[1], 0), a1 = P(x, ext[3], 0), b0 = P(x, ext[1], 22), b1 = P(x, ext[3], 22);
      attr(el, "d", `M${a0.join(" ")}L${a1.join(" ")}L${b1.join(" ")}L${b0.join(" ")}Z`);
      el.style.opacity = String(Math.sin(Math.PI * k) * 0.9);
      moving = true;
    }
    for (const [id, el] of fronts) if (!liveFronts.has(id)) { el.remove(); fronts.delete(id); }

    // the read-out follows whatever is under the pointer while it changes
    if (hover) say();
    return moving;
  }

  const loop = register(stage, draw);
  bag.add(loop.unregister);
  frame();

  return {
    update(s) {
      state = s;
      loop.wake();
    },
    zoom(k) {
      if (k === 0) {
        zoom = 1;
        pan = [0, 0];
      } else {
        zoom = Math.min(3.5, Math.max(0.6, zoom * k));
        pan = [pan[0] * k, pan[1] * k];
      }
      frame();
      loop.wake();
    },
    event(e) {
      // props play when their topics come up, or when their team acts
      const actor = e.source.startsWith("agent:") ? e.source.slice(6) : null;
      const team = actor ? persons.get(actor)?.info.team : undefined;
      const acts = e.type === "agent.woke" || e.type === "message.sent" || e.type === "state.patched";
      for (const p of props) {
        const topical = e.topics.some((t) => p.reacts.has(t)) && (e.type === "input.injected" || acts);
        if (topical || (acts && team && team === p.near)) p.prop.trigger(performance.now());
      }
      loop.wake();
    },
    destroy: () => {
      bag.dispose();
      stage.removeAttribute("data-hairline");
    },
  };
}
