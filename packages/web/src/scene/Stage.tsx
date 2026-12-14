// Mounts the imperative scene and frames it like a hairline plate: four
// monospace corners. Top left the area, top right what is under the pointer,
// bottom left what you can do there, bottom right the live read-out (or the
// latest thing that happened, which opens its Why).

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { getState, setState, subscribe, useStore } from "../store";
import type { Read } from "./kit";
import { createScene } from "./scene";

const IDLE_HINT = "hover a team · click a person · drag to pan · scroll to zoom";

export function Stage() {
  const hello = useStore((s) => s.hello);
  const caption = useStore((s) => s.caption);
  const clock = useStore((s) => s.clock);
  const host = useRef<HTMLDivElement>(null);
  const [read, setRead] = useState<Read | null>(null);
  const [, tick] = useState(0);

  useLayoutEffect(() => {
    if (!hello || !host.current) return;
    const scene = createScene(host.current, hello, {
      onHover: setRead,
      onSelect: (id) => setState({ selected: id, focusEvent: null }),
    });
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

  // the caption fades after a while: re-render once a second to drop it
  useEffect(() => {
    const t = setInterval(() => tick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, []);

  if (!hello) return <div className="plate" />;
  const fresh = caption && performance.now() - caption.at < 12000 ? caption : null;
  return (
    <div className="plate">
      <div className="scene" ref={host} />
      <div className="corner tl">
        <span className="area">{hello.scene.area}</span>
        <span className="sub">{hello.company.name}</span>
      </div>
      <div className="corner tr">{read?.name ?? `${hello.teams.length} teams · ${hello.people.length} people`}</div>
      <div className="corner bl">{read?.hint ?? IDLE_HINT}</div>
      {read ? (
        <div className="corner br">{read.read}</div>
      ) : fresh ? (
        <button className="corner br live" onClick={() => setState({ focusEvent: fresh.eventId, selected: null })} title="Why did this happen?">
          {fresh.text}
        </button>
      ) : (
        <div className="corner br">{clock?.label ?? ""}</div>
      )}
    </div>
  );
}
