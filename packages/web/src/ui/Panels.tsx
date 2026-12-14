import { Hub, Sieve } from "@lucasmarkes/hairline/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Personality } from "./Personality";
import { agentOf, api, describe, EXTERNAL, personName, setState, useStore } from "../store";
import type { RoutingStage, SimEvent } from "../types";

const fmtSim = (t: number) => {
  const d = Math.floor(t / 1440);
  const h = Math.floor((t % 1440) / 60);
  const m = Math.floor(t % 60);
  return `D${d} ${["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][d % 7]} ${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
};

export function TopBar({ mode, onTheme }: { mode: "light" | "dark"; onTheme: () => void }) {
  const hello = useStore((s) => s.hello);
  const clock = useStore((s) => s.clock);
  const connected = useStore((s) => s.connected);
  if (!hello || !clock) return <div className="topbar">{connected ? "Loading…" : "Connecting to the simulator…"}</div>;
  const speeds = [2, 6, 20, 60];
  return (
    <div className="topbar">
      <div className="brand">
        <div className="company">{hello.company.name}</div>
        <div className="scenario">
          {hello.scenario.title}
          {hello.offline && <span className="badge" title="No API key: heuristics stand in for the models">offline</span>}
        </div>
      </div>
      <div className="clock">
        <button className="icon" onClick={() => api.control({ playing: !clock.playing })} aria-label={clock.playing ? "Pause" : "Play"}>
          {clock.playing ? "❚❚" : "▶"}
        </button>
        <span className="time">{clock.label}</span>
        {speeds.map((s) => (
          <button key={s} className={`chip ${clock.speed === s ? "on" : ""}`} onClick={() => api.control({ speed: s })} title={`${s} simulated minutes per second`}>
            {s}×
          </button>
        ))}
        <button className={`chip ${clock.skipQuiet ? "on" : ""}`} onClick={() => api.control({ skipQuiet: !clock.skipQuiet })} title="Jump over stretches where nobody has anything to react to">
          skip quiet
        </button>
      </div>
      <div className="meter" title="Routing funnel and spend so far">
        <span>{clock.stats.routed} events</span>
        <span>{clock.stats.glanced} glances</span>
        <span>{clock.stats.wakes} wakes</span>
        <span>${clock.cost_usd.toFixed(3)}</span>
        {clock.stopReason && <span className="warn">stopped: {clock.stopReason}</span>}
      </div>
      <button className="chip theme" onClick={onTheme} title="Switch light and dark">
        {mode === "dark" ? "light" : "dark"}
      </button>
    </div>
  );
}

const FEED_TYPES = new Set(["input.injected", "user.chat", "message.sent", "agent.woke", "state.patched", "state.conflict", "agent.ignored", "agent.blocked", "context.requested", "profile.change_proposed", "run.degraded"]);

export function Feed() {
  const events = useStore((s) => s.events);
  const orange = useStore((s) => s.orange);
  const items = useMemo(() => events.filter((e) => FEED_TYPES.has(e.type)).slice(-80).reverse(), [events]);
  return (
    <div className="panel">
      <div className="panel-title">What happened</div>
      {items.length === 0 && (
        <div className="empty">
          <Hub className="figure" intensity={0.6} play label="The company, waiting for something to happen" />
          <div className="muted">Nothing yet. Send something with the command bar, or press play.</div>
        </div>
      )}
      {items.map((e) => (
        <button key={e.id} className={`feed-item ${orange.has(e.id) ? "orange" : ""}`} onClick={() => setState({ focusEvent: e.id, selected: null })}>
          <span className="t">{fmtSim(e.ts_sim)}</span>
          <span>{describe(e)}</span>
        </button>
      ))}
    </div>
  );
}

/** Everything traces back: for any event, show who saw it, who glanced, who acted, and why. */
export function Why({ eventId }: { eventId: string }) {
  const events = useStore((s) => s.events);
  const e = events.find((x) => x.id === eventId);
  const routing = events.find((x) => x.type === "routing.decided" && x.payload.event_id === eventId);
  const effects = events.filter((x) => x.causation_id === eventId && x.type !== "routing.decided");
  const cause = e?.causation_id ? events.find((x) => x.id === e.causation_id) : undefined;
  if (!e) return <div className="panel">Event not in view any more.</div>;
  const stages = (routing?.payload.stages ?? []) as RoutingStage[];
  const byAgent = new Map<string, RoutingStage[]>();
  for (const s of stages) byAgent.set(s.agent, [...(byAgent.get(s.agent) ?? []), s]);
  const body = e.payload.body ?? e.payload.thought ?? e.payload.reason ?? "";
  return (
    <div className="panel">
      <div className="panel-title">
        <button className="link" onClick={() => setState({ focusEvent: null })}>← back</button> Why
      </div>
      <div className="why-head">{describe(e) ?? e.type}</div>
      <div className="muted small">{fmtSim(e.ts_sim)} · {e.type} · {e.id}</div>
      {body && <blockquote>{String(body)}</blockquote>}
      {cause && (
        <button className="link small" onClick={() => setState({ focusEvent: cause.id })}>
          caused by: {describe(cause) ?? cause.type}
        </button>
      )}
      {routing && (
        <>
          <div className="subhead">Who noticed it</div>
          <Sieve className="figure small-figure" intensity={0.5} play label="The routing cascade: rule filter, score, glance, wake" />
          <div className="muted small">{routing.payload.summary}</div>
          {(() => {
            const filtered = [...byAgent.values()].filter((ss) => ss.length === 1 && ss[0]!.stage === "rule" && !ss[0]!.passed);
            if (!filtered.length) return null;
            const reasons = [...new Set(filtered.map((ss) => ss[0]!.reason))].join(", ");
            return <div className="muted small">{filtered.length} filtered out before any model call ({reasons})</div>;
          })()}
          <table className="stages">
            <tbody>
              {[...byAgent.entries()].filter(([, ss]) => !(ss.length === 1 && ss[0]!.stage === "rule" && !ss[0]!.passed)).map(([agent, ss]) => {
                const rule = ss.find((s) => s.stage === "rule");
                const score = ss.find((s) => s.stage === "score");
                const glance = ss.find((s) => s.stage === "glance");
                const outcome = glance ? glance.decision : ss.find((s) => s.stage === "wake") ? "act" : ss.find((s) => s.stage === "digest") ? "later" : rule?.passed ? "below threshold" : "not their topic";
                return (
                  <tr key={agent} className={outcome === "act" ? "act" : ""}>
                    <td>
                      <button className="link" onClick={() => setState({ selected: agent, focusEvent: null })}>{personName(agent)}</button>
                    </td>
                    <td className="outcome">{outcome}</td>
                    <td className="muted small">
                      {glance?.reason ?? score?.reason ?? (score?.score !== undefined ? `score ${score.score} vs ${score.threshold}` : rule?.reason)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}
      {effects.length > 0 && (
        <>
          <div className="subhead">What it led to</div>
          {effects.map((x) => (
            <button key={x.id} className="feed-item" onClick={() => setState({ focusEvent: x.id })}>
              {describe(x) ?? x.type}
            </button>
          ))}
        </>
      )}
    </div>
  );
}

function bar(v: number) {
  return <span className="bar"><span style={{ width: `${Math.round(v * 100)}%` }} /></span>;
}

/** Talk: chat with one person; optionally see what they think next to what they say. */
export function Person({ id }: { id: string }) {
  const hello = useStore((s) => s.hello);
  const live = useStore((s) => s.people[id]);
  const events = useStore((s) => s.events);
  const showThoughts = useStore((s) => s.showThoughts);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [tab, setTab] = useState<"talk" | "personality">("talk");
  const scroller = useRef<HTMLDivElement>(null);
  const p = hello?.people.find((x) => x.id === id);

  const convo = useMemo(
    () =>
      events.filter(
        (e) =>
          (e.type === "user.chat" && e.audience.includes(id)) ||
          (e.type === "message.sent" && (agentOf(e.source) === id || (e.payload.to as string[]).includes(id))) ||
          (e.type === "input.injected" && e.audience.includes(id)) ||
          (showThoughts && e.type === "agent.thought" && agentOf(e.source) === id),
      ),
    [events, id, showThoughts],
  );
  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  }, [convo.length]);
  useEffect(() => {
    const last = convo[convo.length - 1];
    if (pending && last && last.type === "message.sent" && (last.payload.to as string[]).includes("external:user")) setPending(false);
  }, [convo, pending]);

  if (!p) return null;
  const send = async () => {
    const t = text.trim();
    if (!t) return;
    setError(null);
    try {
      await api.chat(id, t);
      setText("");
      setPending(true);
    } catch (err) {
      setError((err as Error).message);
    }
  };
  const line = (e: SimEvent) => {
    const mine = e.type === "user.chat";
    const self = agentOf(e.source) === id;
    const thought = e.type === "agent.thought";
    const to = e.type === "message.sent" ? (e.payload.to as string[]).map((t) => (t === "external:user" ? "you" : t.startsWith("external:") ? t.slice(9) : personName(t))).join(", ") : "";
    const from = mine ? "You" : e.type === "input.injected" ? e.payload.external_sender ?? "You" : personName(agentOf(e.source));
    return (
      <div key={e.id} className={`msg ${mine ? "mine" : ""} ${thought ? "thought" : ""} ${self && !thought ? "theirs" : ""}`} onClick={() => setState({ focusEvent: e.id })}>
        <div className="meta">
          {thought ? "thinks" : `${from}${to ? ` → ${to}` : ""}`} · {fmtSim(e.ts_sim)}
        </div>
        <div>{String(e.payload.body ?? e.payload.thought ?? "")}</div>
      </div>
    );
  };
  return (
    <div className="panel person">
      <div className="panel-title">
        <button className="link" onClick={() => setState({ selected: null })}>← back</button> {p.name}
      </div>
      <div className="role">{p.title}</div>
      <div className="muted small">
        {p.mbti} · {p.personality.grounding.split(":")[0]} · may commit up to {p.approval_limit_eur.toLocaleString("de-DE")} €
      </div>
      <div className="tabs">
        <button className={`chip ${tab === "talk" ? "on" : ""}`} onClick={() => setTab("talk")}>Talk</button>
        <button className={`chip ${tab === "personality" ? "on" : ""}`} onClick={() => setTab("personality")}>Personality</button>
      </div>
      {tab === "personality" && <Personality card={p.personality} />}
      {live && (
        <div className="vitals">
          <div>mood {bar(live.mood)}</div>
          <div>energy {bar(live.energy)}</div>
          <div>stress {bar(live.stress)}</div>
          <div className="muted small">
            {live.absent ? `away (${live.absent}) · ` : ""}woke {live.wakesToday}/{live.budget} today · {live.unread} unread · {live.digest} noted for later
          </div>
        </div>
      )}
      {tab === "talk" && (
        <>
      <label className="toggle">
        <input type="checkbox" checked={showThoughts} onChange={(e) => setState({ showThoughts: e.target.checked })} /> show what they think, next to what they say
      </label>
      <div className="convo" ref={scroller}>
        {convo.length === 0 && <div className="muted">No conversation yet. Ask {p.name.split(" ")[0]} something.</div>}
        {convo.map(line)}
        {pending && <div className="muted small typing">{p.name.split(" ")[0]} has your message…</div>}
      </div>
      <div className="talk">
        <textarea
          value={text}
          placeholder={`Message ${p.name.split(" ")[0]}…`}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <button onClick={() => void send()}>Send</button>
      </div>
      {error && <div className="warn small">{error}</div>}
      {live && live.memory.length > 0 && (
        <details className="memory">
          <summary>Memory ({live.memory.length} recent)</summary>
          {live.memory.map((m, i) => (
            <div key={i} className="small">
              <b>{m.bucket}</b> {m.text}
            </div>
          ))}
        </details>
      )}
        </>
      )}
    </div>
  );
}

/**
 * One input surface. Plain syntax for now:
 *   @maint Wie sieht die RTG-Verfügbarkeit aus?          chat with a person
 *   email maint, it: Betreff | Text                      an email from you (or "from Name:" prefix)
 *   news: Text                                           a news item to the whole company
 */
export function CommandBar() {
  const hello = useStore((s) => s.hello);
  const [text, setText] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const ids = hello?.people.map((p) => p.id) ?? [];

  const run = async () => {
    const t = text.trim();
    if (!t) return;
    try {
      let m: RegExpMatchArray | null;
      if ((m = t.match(/^@([\w-]+)\s+([\s\S]+)$/))) {
        await api.chat(m[1]!, m[2]!);
        setState({ selected: m[1]!, focusEvent: null });
        setMsg({ ok: true, text: `Sent to ${personName(m[1]!)}` });
      } else if ((m = t.match(/^email\s+([\w-]+(?:\s*,\s*[\w-]+)*)\s*:\s*(?:from\s+([^:|]+):\s*)?([^|]+)\|([\s\S]+)$/i))) {
        const to = m[1]!.split(",").map((x) => x.trim());
        await api.inject({ kind: "email", channel: "email", to, from: m[2]?.trim() || "You", title: m[3]!.trim(), body: m[4]!.trim() });
        setMsg({ ok: true, text: `Email delivered to ${to.map(personName).join(", ")}` });
      } else if ((m = t.match(/^news\s*:\s*([\s\S]+)$/i))) {
        const [title, ...rest] = m[1]!.split("|");
        await api.inject({ kind: "news", channel: "press", from: "News", title: title!.trim(), body: (rest.join("|") || title!).trim() });
        setMsg({ ok: true, text: "News published to the whole company" });
      } else {
        setMsg({ ok: false, text: `Try "@${ids[0] ?? "id"} question", "email ${ids[0] ?? "id"}: subject | text" or "news: headline | text"` });
        return;
      }
      setText("");
    } catch (err) {
      setMsg({ ok: false, text: (err as Error).message });
    }
  };

  return (
    <div className="commandbar">
      <input
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && void run()}
        placeholder={`@person question  ·  email ${ids.slice(0, 2).join(", ") || "id"}: subject | text  ·  news: headline | text`}
        list="people-ids"
      />
      <button onClick={() => void run()}>Send</button>
      {msg && <span className={msg.ok ? "ok small" : "warn small"}>{msg.text}</span>}
      <datalist id="people-ids">
        {ids.map((id) => (
          <option key={id} value={`@${id} `} />
        ))}
      </datalist>
    </div>
  );
}

export function Side() {
  const selected = useStore((s) => s.selected);
  const focus = useStore((s) => s.focusEvent);
  if (focus) return <Why eventId={focus} />;
  if (selected && selected !== EXTERNAL) return <Person id={selected} />;
  return <Feed />;
}
