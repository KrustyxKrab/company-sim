// Pack props: figures a Company Pack can put next to a team's terrace via
// `scene.props` in company.yaml. Each is a small hairline figure with its own
// read-out; it plays one cycle each time something it reacts to happens.
//
// Local axes: a runs away from the middle of the tile, b across, z up.

import { EASE_LIFT, spring, stepS, type Spring } from "../iso/motion";
import { block, boxWorld, cls, line, mk, post, registerProp, solid, toWorld, type Frame, type Placement, type Prop, type Solid } from "./kit";

const near = (f: Frame, x: number, y: number) => x * Math.sin(f.C.az) + y * Math.cos(f.C.az);

/** Keeps a group's children in back-to-front order, moving nodes only when the order changes. */
function reorder(g: SVGGElement, items: Array<{ el: Element; key: number }>) {
  items.sort((a, b) => a.key - b.key);
  let i = 0;
  for (const it of items) {
    if (g.children[i] !== it.el) g.insertBefore(it.el, g.children[i] ?? null);
    i++;
  }
}

/* ───── ship-to-shore crane ───── */

const SHIP = 6, LAND = 18, SEA = 42, TOP = 22, CYCLE = 6400, BOX = 3;
const PHASES: Array<[number, string]> = [
  [0.2, "trolley out"],
  [0.33, "lowering"],
  [0.48, "hoisted"],
  [0.68, "travelling"],
  [0.82, "landing"],
  [1, "released"],
];
const seg = (k: number, a: number, b: number) => EASE_LIFT(Math.min(1, Math.max(0, (k - a) / (b - a))));

registerProp("sts-crane", {
  size: [50, 16],
  make(g, at, spec) {
    const w = (a: number, b: number) => toWorld(at, a, b);
    const bx = (a0: number, b0: number, a1: number, b1: number) => boxWorld(at, a0, b0, a1, b1);

    // ground: quay edge, ship with its boxes, the landing pile
    const ground = mk("g", {}, g);
    const quay = [0, 1, 2].map(() => mk("path", { class: "nf lo dash" }, ground));
    const hull = solid(ground);
    const shipBoxes = Array.from({ length: SHIP }, () => solid(ground));
    const pile = Array.from({ length: 3 }, () => solid(ground));

    // the frame, re-sorted around the payload each frame
    const body = mk("g", {}, g);
    const legs = [[12, -5], [12, 5], [24, -5], [24, 5]].map(([a, b]) => ({ el: solid(body), a: a!, b: b! }));
    const payload = mk("g", {}, body);
    const hoist = [mk("path", { class: "nf" }, payload), mk("path", { class: "nf" }, payload)];
    const box = solid(payload);
    const spreader = solid(payload);

    const top = mk("g", {}, g);
    const girders = [solid(top), solid(top), solid(top), solid(top)];
    const boom = solid(top);
    const trolley = solid(top);
    const house = solid(top);
    const tower = solid(top);
    const stays = [mk("path", { class: "nf lo" }, top), mk("path", { class: "nf lo" }, top)];

    let onShip = SHIP, piled = 0, moved = 0;
    let t0 = -1, queued = 0, carrying = false, phase = "at rest";
    const lift: Spring = spring(0, { k: 120, c: 14 });

    const prop: Prop = {
      box: bx(0, -8, 50, 8),
      height: 50,
      trigger(now) {
        if (t0 < 0) t0 = now;
        else queued = Math.min(3, queued + 1);
      },
      read: () => ({
        name: (spec.label ?? "Container crane").toUpperCase(),
        hint: "click to hoist",
        read: `box ${Math.max(1, moved + (carrying ? 1 : 0))} of ${SHIP} · ${phase}`,
      }),
      draw(f) {
        const { P, front, now } = f;
        // the cycle
        let t = LAND, zh = TOP, k = 0;
        if (t0 >= 0) {
          k = Math.min(1, (now - t0) / CYCLE);
          if (k >= 0.33 && !carrying && k < 0.82) {
            if (onShip === 0) { onShip = SHIP; piled = 0; moved = 0; }
            onShip--;
            if (piled >= 3) piled = 0; // the pile was trucked away while the box was in the air
            carrying = true;
          }
          if (k >= 0.82 && carrying) {
            carrying = false;
            piled++;
            moved++;
            lift.v = 6;
          }
          t = LAND + (SEA - LAND) * (seg(k, 0, 0.2) - seg(k, 0.48, 0.68));
          // zh is the bottom of the box (or where it would be); the spreader hangs BOX above it
          const land = (carrying ? piled : piled - 1) * BOX;
          zh = k < 0.2 ? TOP : k < 0.33 ? TOP - (TOP - 4) * seg(k, 0.2, 0.33) : k < 0.48 ? 4 + (TOP - 4) * seg(k, 0.33, 0.48)
            : k < 0.68 ? TOP : k < 0.82 ? TOP - (TOP - land) * seg(k, 0.68, 0.82) : land + (TOP - land) * seg(k, 0.82, 1);
          phase = PHASES.find(([end]) => k < end)?.[1] ?? "released";
          if (k >= 1) {
            t0 = queued > 0 ? now : -1;
            if (queued > 0) queued--;
            phase = t0 < 0 ? "at rest" : phase;
          }
        }
        const moving = stepS(lift, f.dt) || t0 >= 0;
        const bump = lift.x * 0.15;

        // ground
        quay.forEach((q, i) => line(q, P(...w(31 + i * 1.2, -9), 0), P(...w(31 + i * 1.2, 9), 0)));
        block(P, front, hull, bx(34, -7.5, 50, 7.5), 0, 4, 1.6, 0.8);
        shipBoxes.forEach((s, i) => {
          const show = i < onShip;
          s.g.style.display = show ? "" : "none";
          if (!show) return;
          const col = i % 3, row = Math.floor(i / 3);
          const a = 36 + col * 4.6;
          block(P, front, s, bx(a, row ? 0.6 : -7, a + 4, row ? 7 : -0.6), 4, 4 + BOX, 0.3, 0.35);
        });
        pile.forEach((s, i) => {
          const show = i < piled;
          s.g.style.display = show ? "" : "none";
          if (show) block(P, front, s, bx(LAND - 1.6, -4, LAND + 1.6, 4), i * BOX, (i + 1) * BOX, 0.3, 0.35);
        });

        // legs and the payload, back to front
        for (const l of legs) post(P, front, l.el, ...w(l.a, l.b), 0.9, 0, 30);
        const sz = zh + BOX;
        line(hoist[0]!, P(...w(t, -1.2), 33), P(...w(t, -1.2), sz + 0.6));
        line(hoist[1]!, P(...w(t, 1.2), 33), P(...w(t, 1.2), sz + 0.6));
        block(P, front, spreader, bx(t - 1.7, -4.4, t + 1.7, 4.4), sz, sz + 0.6, 0.2);
        box.g.style.display = carrying ? "" : "none";
        if (carrying) block(P, front, box, bx(t - 1.6, -4, t + 1.6, 4), zh, sz, 0.3, 0.35);
        reorder(body, [
          ...legs.map((l) => ({ el: l.el.g, key: near(f, ...w(l.a, l.b)) })),
          { el: payload, key: near(f, ...w(t, 0)) },
        ]);
        for (const s of [spreader, box]) cls(s.sil, carrying || t0 >= 0 ? "sil hi" : "sil");

        // girders, boom, trolley, machinery house, tower and stays
        block(P, front, girders[0]!, bx(10.5, -5.8, 25.5, -4.2), 28, 31);
        block(P, front, girders[1]!, bx(10.5, 4.2, 25.5, 5.8), 28, 31);
        block(P, front, girders[2]!, bx(11.3, -5.8, 12.7, 5.8), 29, 31);
        block(P, front, girders[3]!, bx(23.3, -5.8, 24.7, 5.8), 29, 31);
        block(P, front, boom, bx(0, -1.9, 50, 1.9), 33 + bump, 35.5 + bump, 0.4, 0.5);
        block(P, front, trolley, bx(t - 2, -2.6, t + 2, 2.6), 35.5 + bump, 37 + bump, 0.3);
        cls(trolley.sil, t0 >= 0 ? "sil hi" : "sil");
        block(P, front, house, bx(0, -4, 8, 4), 35.5 + bump, 41 + bump, 0.6, 0.6);
        post(P, front, tower, ...w(16, 0), 0.7, 35.5 + bump, 50 + bump);
        line(stays[0]!, P(...w(16, 0), 50 + bump), P(...w(50, 0), 35.5 + bump));
        line(stays[1]!, P(...w(16, 0), 50 + bump), P(...w(1, 0), 41 + bump));
        return moving;
      },
    };
    return prop;
  },
});

/* ───── container stack ───── */

const COLS = 3, ROWS = 2, BH = 4.5;
const START = [2, 1, 3, 0, 2, 1];

registerProp("container-stack", {
  size: [26, 19],
  make(g, at, spec) {
    const bx = (a0: number, b0: number, a1: number, b1: number) => boxWorld(at, a0, b0, a1, b1);
    const slots = Array.from({ length: COLS * ROWS }, (_, i) => {
      const r = Math.floor(i / COLS), c = i % COLS;
      return { a: r * 13.5, b: -8.25 + c * 5.5, h: START[i] ?? 1, els: [] as Solid[] };
    });
    const floor = mk("path", { class: "nf lo dash" }, g);
    const boxes = mk("g", {}, g);
    let next = 0, last = -1;
    const drop: Spring = spring(0, { k: 160, c: 16 });

    const ensure = (s: (typeof slots)[number]) => {
      while (s.els.length < s.h) s.els.push(solid(boxes));
      while (s.els.length > s.h) s.els.pop()!.g.remove();
    };
    slots.forEach(ensure);

    return {
      box: bx(0, -9, 26, 9),
      height: 4 * BH,
      trigger() {
        // the next slot gets a box; a full one is cleared first
        const s = slots[next]!;
        s.h = s.h >= 4 ? 1 : s.h + 1;
        ensure(s);
        last = next;
        next = (next + 1) % slots.length;
        drop.x = 14;
        drop.v = 0;
      },
      read: () => ({
        name: (spec.label ?? "Container stack").toUpperCase(),
        hint: "click to stack a box",
        read: `${slots.reduce((a, s) => a + s.h, 0)} boxes · ${COLS * ROWS} slots`,
      }),
      draw(f) {
        const { P, front } = f;
        const moving = stepS(drop, f.dt);
        const [x0, y0, x1, y1] = bx(-1, -9.5, 26.5, 9.5);
        floor.setAttribute("d", `M${P(x0, y0, 0).join(" ")}L${P(x1, y0, 0).join(" ")}L${P(x1, y1, 0).join(" ")}L${P(x0, y1, 0).join(" ")}Z`);
        const items: Array<{ el: Element; key: number }> = [];
        slots.forEach((s, si) => {
          const b = bx(s.a, s.b - 2.5, s.a + 12, s.b + 2.5);
          const key = near(f, (b[0] + b[2]) / 2, (b[1] + b[3]) / 2);
          s.els.forEach((el, j) => {
            const up = si === last && j === s.els.length - 1 ? Math.max(0, drop.x) : 0;
            block(P, front, el, b, j * BH + up, (j + 1) * BH + up, 0.3, 0.4);
            cls(el.sil, up > 0.05 ? "sil hi" : "sil");
            items.push({ el: el.g, key: key + j * 0.001 });
          });
        });
        reorder(boxes, items);
        return moving;
      },
    };
  },
});

/* ───── server racks: units light up with load ───── */

registerProp("server-rack", {
  size: [8, 22],
  make(g, at, spec) {
    const bx = (a0: number, b0: number, a1: number, b1: number) => boxWorld(at, a0, b0, a1, b1);
    const RACKS = 3, UNITS = 6, UH = 3.6;
    const units = Array.from({ length: RACKS * UNITS }, () => solid(g));
    const lit = new Float64Array(RACKS * UNITS); // time each unit stays lit until
    let busy = 0, burst = 0;
    return {
      box: bx(0, -11, 8, 11),
      height: UNITS * UH,
      trigger(now) {
        burst++;
        for (let i = 0; i < units.length; i++) if ((i * 7 + burst * 5) % 3 === 0) lit[i] = now + 900 + ((i * 131) % 7) * 220;
      },
      read: () => ({ name: (spec.label ?? "Server racks").toUpperCase(), hint: "click to send load", read: `${RACKS} racks · ${busy} of ${units.length} units busy` }),
      draw(f) {
        const items: Array<{ el: Element; key: number }> = [];
        busy = 0;
        let moving = false;
        units.forEach((u, i) => {
          const r = Math.floor(i / UNITS), j = i % UNITS;
          const b = bx(0, -11 + r * 7.5, 7, -11 + r * 7.5 + 6.5);
          block(f.P, f.front, u, b, j * UH, (j + 1) * UH - 0.4, 0.4, 0.5);
          const on = lit[i]! > f.now;
          if (on) { busy++; moving = true; }
          cls(u.sil, on ? "sil hi" : "sil");
          cls(u.cr, on ? "nf hi" : "nf lo");
          items.push({ el: u.g, key: near(f, (b[0] + b[2]) / 2, (b[1] + b[3]) / 2) + j * 0.001 });
        });
        reorder(g, items);
        return moving;
      },
    };
  },
});

/* ───── warehouse racks: bays fill and empty ───── */

registerProp("warehouse-rack", {
  size: [12, 26],
  make(g, at, spec) {
    const bx = (a0: number, b0: number, a1: number, b1: number) => boxWorld(at, a0, b0, a1, b1);
    const w = (a: number, b: number) => toWorld(at, a, b);
    const LEVELS = 3, BAYS = 3, LH = 7;
    const parts: Array<{ el: Solid; key: () => number; draw: (f: Frame) => void }> = [];
    const filled = [1, 0, 1, 1, 0, 0, 0, 1, 0];
    const drop: Spring = spring(0, { k: 150, c: 15 });
    let last = -1, next = 0;
    // uprights and shelves are fixed; pallets come and go
    const ups: Array<[number, number]> = [];
    for (const a of [0, 10]) for (let k = 0; k <= BAYS; k++) ups.push([a, -13 + k * (26 / BAYS)]);
    const upright = ups.map(() => solid(g));
    const shelves = Array.from({ length: LEVELS }, () => solid(g));
    const pallets = filled.map(() => solid(g));
    void parts;
    return {
      box: bx(0, -13, 10, 13),
      height: LEVELS * LH + 2,
      trigger() {
        filled[next] = filled[next] ? 0 : 1;
        last = filled[next] ? next : -1;
        next = (next + 4) % filled.length;
        drop.x = 8;
        drop.v = 0;
      },
      read: () => ({ name: (spec.label ?? "Warehouse racks").toUpperCase(), hint: "click to move a pallet", read: `${filled.filter(Boolean).length} of ${filled.length} bays full` }),
      draw(f) {
        const moving = stepS(drop, f.dt);
        const items: Array<{ el: Element; key: number }> = [];
        upright.forEach((u, i) => {
          post(f.P, f.front, u, ...w(ups[i]![0], ups[i]![1]), 0.5, 0, LEVELS * LH + 1);
          items.push({ el: u.g, key: near(f, ...w(ups[i]![0], ups[i]![1])) + 5 });
        });
        shelves.forEach((s2, l) => {
          block(f.P, f.front, s2, bx(0, -13, 10, 13), l * LH + LH - 0.8, l * LH + LH, 0.3);
          items.push({ el: s2.g, key: -1e6 + l * 10 });
        });
        pallets.forEach((p, i) => {
          const l = Math.floor(i / BAYS), k = i % BAYS;
          p.g.style.display = filled[i] ? "" : "none";
          const b = bx(1.5, -13 + k * (26 / BAYS) + 1.2, 8.5, -13 + (k + 1) * (26 / BAYS) - 1.2);
          const up = i === last ? Math.max(0, drop.x) : 0;
          const z = l === 0 ? 0 : l * LH;
          block(f.P, f.front, p, b, z + up, z + 4.5 + up, 0.4, 0.5);
          cls(p.sil, up > 0.05 ? "sil hi" : "sil");
          items.push({ el: p.g, key: -1e6 + l * 10 + 1 + near(f, (b[0] + b[2]) / 2, (b[1] + b[3]) / 2) * 1e-4 });
        });
        reorder(g, items);
        return moving;
      },
    };
  },
});

/* ───── production line: crates ride a belt through a station ───── */

registerProp("conveyor", {
  size: [34, 10],
  make(g, at, spec) {
    const bx = (a0: number, b0: number, a1: number, b1: number) => boxWorld(at, a0, b0, a1, b1);
    const w = (a: number, b: number) => toWorld(at, a, b);
    const legs = [2, 12, 22, 32].flatMap((a) => [[a, -3], [a, 3]] as Array<[number, number]>);
    const legEls = legs.map(() => solid(g));
    const belt = solid(g);
    const crates = mk("g", {}, g);
    const station = [solid(g), solid(g), solid(g)];
    const flying: Array<{ t0: number; el: Solid }> = [];
    let through = 0;
    const RIDE = 4200;
    return {
      box: bx(0, -5, 34, 5),
      height: 16,
      trigger(now) {
        flying.push({ t0: now, el: solid(crates) });
      },
      read: () => ({ name: (spec.label ?? "Production line").toUpperCase(), hint: "click to start a crate", read: `${through} crate${through === 1 ? "" : "s"} through · ${flying.length} on the belt` }),
      draw(f) {
        legs.forEach(([a, b], i) => post(f.P, f.front, legEls[i]!, ...w(a, b), 0.5, 0, 5));
        block(f.P, f.front, belt, bx(0, -4, 34, 4), 5, 6.4, 1.2, 0.7);
        for (let i = flying.length - 1; i >= 0; i--) {
          const c = flying[i]!;
          const k = (f.now - c.t0) / RIDE;
          if (k >= 1) { c.el.g.remove(); flying.splice(i, 1); through++; continue; }
          const a = 1 + k * 30;
          block(f.P, f.front, c.el, bx(a, -2.5, a + 3.5, 2.5), 6.4, 9.8, 0.4, 0.5);
          cls(c.el.sil, a > 14 && a < 18 ? "sil hi" : "sil");
        }
        // the station straddles the belt: two posts and a head, drawn over the crates
        block(f.P, f.front, station[0]!, bx(15, -5.5, 18, -4.3), 0, 15, 0.4);
        block(f.P, f.front, station[1]!, bx(15, 4.3, 18, 5.5), 0, 15, 0.4);
        block(f.P, f.front, station[2]!, bx(14.5, -5.8, 18.5, 5.8), 13, 16, 0.6, 0.6);
        const busy = flying.some((c) => { const a = 1 + ((f.now - c.t0) / RIDE) * 30; return a > 12 && a < 18; });
        for (const s2 of station) cls(s2.sil, busy ? "sil hi" : "sil");
        reorder(g, [
          ...legEls.map((l, i) => ({ el: l.g, key: near(f, ...w(legs[i]![0], legs[i]![1])) - 100 })),
          { el: belt.g, key: -50 },
          { el: crates, key: -40 },
          { el: station[0]!.g, key: near(f, ...w(16.5, -5)) },
          { el: station[1]!.g, key: near(f, ...w(16.5, 5)) },
          { el: station[2]!.g, key: 1e6 },
        ]);
        return flying.length > 0;
      },
    };
  },
});

/* ───── storefront: a counter and a queue ───── */

registerProp("storefront", {
  size: [26, 18],
  make(g, at, spec) {
    const bx = (a0: number, b0: number, a1: number, b1: number) => boxWorld(at, a0, b0, a1, b1);
    const w = (a: number, b: number) => toWorld(at, a, b);
    const shop = solid(g), awning = solid(g);
    const queue = mk("g", {}, g);
    const people: Array<{ until: number; body: Solid; head: SVGEllipseElement }> = [];
    let served = 0;
    return {
      box: bx(0, -9, 26, 9),
      height: 16,
      trigger(now) {
        if (people.length >= 5) return;
        const pg = mk("g", {}, queue);
        people.push({ until: now + 3000 + people.length * 1400, body: solid(pg), head: mk("ellipse", {}, pg) });
      },
      read: () => ({ name: (spec.label ?? "Storefront").toUpperCase(), hint: "click to send a customer", read: `${people.length} in the queue · ${served} served` }),
      draw(f) {
        block(f.P, f.front, shop, bx(0, -9, 12, 9), 0, 13, 0.8, 0.7);
        block(f.P, f.front, awning, bx(11, -9.5, 15, 9.5), 10, 11.2, 0.4, 0.5);
        for (let i = people.length - 1; i >= 0; i--) if (people[i]!.until <= f.now) { people[i]!.body.g.parentElement!.remove(); people.splice(i, 1); served++; }
        const items: Array<{ el: Element; key: number }> = [];
        people.forEach((p, i) => {
          const [x, y] = w(17 + i * 3.4, -2 + (i % 2) * 1.5);
          post(f.P, f.front, p.body, x, y, 1.2, 0, 3.4);
          const q = f.P(x, y, 5);
          p.head.setAttribute("cx", String(q[0]));
          p.head.setAttribute("cy", String(q[1]));
          p.head.setAttribute("rx", String(1.2 * f.C.S));
          p.head.setAttribute("ry", String(1.2 * f.C.S));
          items.push({ el: p.body.g.parentElement!, key: near(f, x, y) });
        });
        reorder(queue, items);
        reorder(g, [
          { el: shop.g, key: near(f, ...w(6, 0)) },
          { el: awning.g, key: near(f, ...w(13, 0)) + 0.5 },
          { el: queue, key: near(f, ...w(17, 0)) },
        ]);
        return people.length > 0;
      },
    };
  },
});

/* ───── office tower: a floor lights up when the team acts ───── */

registerProp("office", {
  size: [14, 14],
  make(g, at, spec) {
    const bx = (a0: number, b0: number, a1: number, b1: number) => boxWorld(at, a0, b0, a1, b1);
    const FLOORS = 7, FH = 5;
    const floors = Array.from({ length: FLOORS }, () => solid(g));
    const lit = new Float64Array(FLOORS);
    let n = 0;
    return {
      box: bx(0, -7, 14, 7),
      height: FLOORS * FH,
      trigger(now) {
        lit[n % FLOORS] = now + 2400;
        n++;
      },
      read: () => {
        const now = performance.now();
        const busy = Array.from(lit).filter((t) => t > now).length;
        return { name: (spec.label ?? "Office").toUpperCase(), hint: "click to light a floor", read: `${FLOORS} floors · ${busy} busy` };
      },
      draw(f) {
        let moving = false;
        floors.forEach((fl, i) => {
          block(f.P, f.front, fl, bx(0, -7, 14, 7), i * FH, (i + 1) * FH, 1, i === FLOORS - 1 ? 0.8 : 0);
          const on = lit[i]! > f.now;
          if (on) moving = true;
          cls(fl.sil, on ? "sil hi" : "sil");
        });
        return moving;
      },
    };
  },
});
