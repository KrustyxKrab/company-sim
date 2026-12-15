// Mounts the imperative scene. Hover shows a small tooltip by the pointer
// (moved without React, so it costs nothing per frame). Until the user has
// sent anything, a short guide says what this is and what to do first.

import { useLayoutEffect, useRef } from "react";
import type { Vec2 } from "../iso/iso";
import { getState, setState, subscribe, useStore } from "../store";
import type { Read } from "./kit";
import { createScene, type SceneHandle } from "./scene";

export function Stage() {
  const hello = useStore((s) => s.hello);
  const host = useRef<HTMLDivElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const handle = useRef<SceneHandle | null>(null);

  useLayoutEffect(() => {
    if (!hello || !host.current) return;
    const show = (r: Read | null, at: Vec2 | null) => {
      const el = tip.current;
      if (!el) return;
      if (!r || !at) {
        el.hidden = true;
        return;
      }
      el.hidden = false;
      el.querySelector(".n")!.textContent = r.name;
      el.querySelector(".r")!.textContent = r.read;
      const d = el.querySelector(".d")!;
      d.textContent = r.doing ?? "";
      d.className = `d ${r.tone ?? ""}`;
      el.querySelector(".h")!.textContent = r.hint;
      const w = host.current!.clientWidth;
      const flip = at[0] > w - el.offsetWidth - 24;
      el.style.transform = `translate(${Math.round(flip ? at[0] - 14 - el.offsetWidth : at[0] + 14)}px, ${Math.round(at[1] + 14)}px)`;
    };
    const scene = createScene(host.current, hello, {
      onHover: show,
      onSelect: (id) => setState(id ? { selected: id, focusEvent: null, composer: { mode: "message", to: [id] } } : { selected: null }),
      onGate: () => setState({ composer: { mode: "email", to: getState().composer.to } }),
    });
    handle.current = scene;
    let lastSeq = getState().events.at(-1)?.seq ?? -1;
    scene.update(getState());
    const off = subscribe(() => {
      const s = getState();
      const fresh = [];
      for (let i = s.events.length - 1; i >= 0 && s.events[i]!.seq > lastSeq; i--) fresh.push(s.events[i]!);
      for (const e of fresh.reverse()) scene.event(e);
      lastSeq = s.events.at(-1)?.seq ?? lastSeq;
      scene.update(s);
    });
    return () => {
      off();
      scene.destroy();
    };
  }, [hello]);

  return (
    <div className="plate">
      <div className="scene" ref={host} />
      <div className="tip" ref={tip} hidden>
        <div className="n" />
        <div className="r" />
        <div className="d" />
        <div className="h" />
      </div>
      <Legend />
      <div className="zoom" role="group" aria-label="Zoom">
        <button className="btn icon" onClick={() => handle.current?.zoom(1.25)} aria-label="Zoom in">+</button>
        <button className="btn icon" onClick={() => handle.current?.zoom(0.8)} aria-label="Zoom out">−</button>
        <button className="btn icon" onClick={() => handle.current?.zoom(0)} aria-label="Fit the company" title="Fit (or double-click the map)">⤢</button>
      </div>
    </div>
  );
}

/** What the shapes mean, in one line, bottom left. */
function Legend() {
  return (
    <div className="legend">
      <span>Taller team block: busier team</span>
      <span>Lifted figure: working</span>
      <span>
        <i className="swatch" /> Traced to an injected input
      </span>
    </div>
  );
}
