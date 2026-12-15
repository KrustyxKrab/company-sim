// Generates the diorama layout from the org chart, so any Company Pack gets
// its own tile: the top team in the middle, other teams on a ring around it,
// child teams one step further out next to their parent.

import type { PersonInfo, Team } from "../types";

export interface TerraceLayout {
  team: Team;
  x: number;
  z: number;
  w: number;
  d: number;
  members: string[];
}

export interface Layout {
  terraces: Record<string, TerraceLayout>;
  seats: Record<string, { x: number; z: number; team: string }>;
  gate: { x: number; z: number };
  size: number;
}

export const SEAT = 2.1; // room for a first name under each figure

export function buildLayout(teams: Team[], people: PersonInfo[]): Layout {
  const members = (t: string) => people.filter((p) => p.team === t).map((p) => p.id);
  const roots = teams.filter((t) => !t.parent || !teams.some((x) => x.id === t.parent));
  const center = roots[0] ?? teams[0]!;
  const ring = teams.filter((t) => t.parent === center.id);
  const others = teams.filter((t) => t !== center && !ring.includes(t));

  const pos: Record<string, { x: number; z: number; angle: number }> = { [center.id]: { x: 0, z: 0, angle: 0 } };
  const R = 8;
  ring.forEach((t, i) => {
    const angle = (i / Math.max(1, ring.length)) * Math.PI * 2 + Math.PI / 4;
    pos[t.id] = { x: Math.cos(angle) * R, z: Math.sin(angle) * R, angle };
  });
  // Deeper teams: outward from their parent, slightly rotated so siblings do not overlap.
  const placed = new Set(Object.keys(pos));
  let guard = 0;
  while (placed.size < teams.length && guard++ < 50) {
    for (const t of others) {
      if (placed.has(t.id)) continue;
      const parent = t.parent && pos[t.parent];
      if (!parent) continue;
      const siblings = others.filter((o) => o.parent === t.parent && placed.has(o.id)).length;
      const angle = parent.angle + 0.55 * (siblings % 2 === 0 ? 1 : -1) * (1 + Math.floor(siblings / 2));
      const r = Math.hypot(parent.x, parent.z) + 5.2;
      pos[t.id] = { x: Math.cos(angle) * r, z: Math.sin(angle) * r, angle };
      placed.add(t.id);
    }
  }
  // Orphans (no reachable parent): a row at the back.
  teams.filter((t) => !pos[t.id]).forEach((t, i) => (pos[t.id] = { x: -6 + i * 3.4, z: -10, angle: 0 }));

  const terraces: Layout["terraces"] = {};
  const seats: Layout["seats"] = {};
  for (const t of teams) {
    const m = members(t.id);
    const cols = Math.max(1, Math.ceil(Math.sqrt(m.length)));
    const rows = Math.max(1, Math.ceil(m.length / cols));
    const w = Math.max(2.2, cols * SEAT + 0.9);
    const d = Math.max(2.2, rows * SEAT + 0.9);
    const p = pos[t.id]!;
    terraces[t.id] = { team: t, x: p.x, z: p.z, w, d, members: m };
    m.forEach((id, i) => {
      const c = i % cols;
      const r = Math.floor(i / cols);
      seats[id] = { team: t.id, x: p.x + (c - (cols - 1) / 2) * SEAT, z: p.z + (r - (rows - 1) / 2) * SEAT };
    });
  }
  const extent = Math.max(...Object.values(terraces).map((t) => Math.max(Math.abs(t.x) + t.w / 2, Math.abs(t.z) + t.d / 2)), 6);
  const size = extent * 2 + 3;
  // the gate stands just left of the leftmost terrace, so messages from outside travel a short way
  const left = Object.values(terraces).reduce((a, t) => (t.x - t.w / 2 < a.x - a.w / 2 ? t : a));
  return { terraces, seats, gate: { x: left.x - left.w / 2 - 2.2, z: left.z }, size };
}


