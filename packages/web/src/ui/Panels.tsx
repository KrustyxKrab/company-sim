import { useEffect, useMemo, useRef, useState } from "react";
import { agentOf, api, COMPANY, dayOf, describe, EXTERNAL, personName, setState, timeOf, useStore } from "../store";
import type { RoutingStage, SimEvent } from "../types";
import { Personality } from "./Personality";
import { Profile } from "./Profile";

const FEED_TYPES = new Set(["input.injected", "user.chat", "message.sent", "agent.woke", "state.patched", "state.conflict", "agent.ignored", "agent.blocked", "context.requested", "profile.change_proposed", "run.degraded"]);

function Back({ onClick, label }: { onClick: () => void; label: string }) {
  return (
    <button className="back" onClick={onClick}>
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        <path d="M10 3 5 8l5 5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      {label}
    </button>
  );
}

/** Until the user has sent anything: what this is and what to do first. */
export function StartGuide() {
  const hello = useStore((s) => s.hello);
  const started = useStore((s) => s.started);
  const clock = useStore((s) => s.clock);
  if (!hello || started || hello.watch) return null;
  const lead = hello.people.find((p) => !p.reports_to) ?? hello.people[0];
  return (
    <aside className="guide" aria-label="Getting started">
      <h2>{hello.company.name}, simulated</h2>
      <p>
        Each figure is one employee, standing on their team. They read what reaches them and decide on their own whether to act. Nobody is scripted.
      </p>
      {hello.scenario.task && <p className="task">This run asks: {hello.scenario.task}</p>}
      <ol>
        <li>{clock?.playing ? "The day is running. Watch who picks things up." : "Press Play to let the day run."}</li>
        <li>
          <button className="link" onClick={() => setState({ composer: { mode: "message", to: lead ? [lead.id] : [] }, selected: lead?.id ?? null, focusEvent: null })}>
            Talk to {lead?.name ?? "someone"}
          </button>{" "}
          or click any figure.
        </li>
        <li>
          <button className="link" onClick={() => setState({ composer: { mode: "email", to: [] } })}>
            Send an email from outside
          </button>{" "}
          and see who notices it.
        </li>
      </ol>
      <button className="btn quiet" onClick={() => setState({ started: true })}>
        Got it
      </button>
    </aside>
  );
}

/** What happened, newest first, grouped by simulated day. */
export function Feed() {
  const events = useStore((s) => s.events);
  const orange = useStore((s) => s.orange);
  const hello = useStore((s) => s.hello);
  const items = useMemo(() => events.filter((e) => FEED_TYPES.has(e.type)).slice(-120).reverse(), [events]);
  let lastDay = "";
  return (
    <div className="panel">
      <StartGuide />
      <div className="feed-head">
        <h2>What happened</h2>
        {orange.size > 0 && <SaveTest />}
      </div>
      {items.length === 0 && <p className="muted">{hello?.watch ? "Nothing in the log yet. New events appear as the run goes." : "Nothing yet. Press Play to let the day run, or send something below the map."}</p>}
      <ol className="feed">
        {items.map((e) => {
          const day = dayOf(e.ts_sim);
          const head = day !== lastDay ? day : null;
          lastDay = day;
          return (
            <li key={e.id}>
              {head && <div className="day">{head}</div>}
              <button className="feed-item" onClick={() => setState({ focusEvent: e.id, selected: null })}>
                <span className="t">{timeOf(e.ts_sim).slice(4)}</span>
                <span className="what">
                  {describe(e)}
                  {orange.has(e.id) && <span className="yours">from you</span>}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

/** Keep what you sent in as a test you can replay later (after a change, or many times). */
function SaveTest() {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  if (!open) {
    return msg ? (
      <span className="small muted">{msg}</span>
    ) : (
      <button className="btn quiet small" onClick={() => setOpen(true)} title="Replay what you sent in later, e.g. after a change or many times">
        Save as test
      </button>
    );
  }
  const save = async () => {
    try {
      const r = await api.saveTest({ id: name, title: name });
      setMsg(`Saved ${r.inputs} input(s) to ${r.file}`);
      setOpen(false);
    } catch (err) {
      setMsg((err as Error).message);
    }
  };
  return (
    <form
      className="save-test"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <input autoFocus placeholder="Name, e.g. pilot-offer-v1" value={name} onChange={(e) => setName(e.target.value)} aria-label="Test name" />
      <button className="btn primary small" disabled={!name.trim()}>
        Save
      </button>
      <button type="button" className="btn quiet small" onClick={() => setOpen(false)}>
        Cancel
      </button>
      {msg && <p className="small muted">{msg}</p>}
    </form>
  );
}

const OUTCOME: Record<string, string> = { act: "acted", note: "noted for later", ignore: "let it go", later: "noted for later" };

/** Everything traces back: who noticed an event, who acted, and why. */
export function Why({ eventId }: { eventId: string }) {
  const events = useStore((s) => s.events);
  const e = events.find((x) => x.id === eventId);
  const routing = events.find((x) => x.type === "routing.decided" && x.payload.event_id === eventId);
  const effects = events.filter((x) => x.causation_id === eventId && x.type !== "routing.decided" && FEED_TYPES.has(x.type));
  const cause = e?.causation_id ? events.find((x) => x.id === e.causation_id) : undefined;
  const back = () => setState({ focusEvent: null });
  if (!e) {
    return (
      <div className="panel">
        <Back onClick={back} label="What happened" />
        <p className="muted">This event is no longer in view.</p>
      </div>
    );
  }
  const stages = (routing?.payload.stages ?? []) as RoutingStage[];
  const byAgent = new Map<string, RoutingStage[]>();
  for (const s of stages) byAgent.set(s.agent, [...(byAgent.get(s.agent) ?? []), s]);
  const filtered = [...byAgent.values()].filter((ss) => ss.length === 1 && ss[0]!.stage === "rule" && !ss[0]!.passed);
  const considered = [...byAgent.entries()].filter(([, ss]) => !(ss.length === 1 && ss[0]!.stage === "rule" && !ss[0]!.passed));
  const body = e.payload.body ?? e.payload.thought ?? e.payload.reason ?? "";
  return (
    <div className="panel">
      <Back onClick={back} label="What happened" />
      <h2>{describe(e) ?? e.type}</h2>
      <p className="muted small">{dayOf(e.ts_sim)}, {timeOf(e.ts_sim).slice(4)}</p>
      {body && <blockquote>{String(body)}</blockquote>}
      {cause && (
        <p className="small">
          Caused by{" "}
          <button className="link" onClick={() => setState({ focusEvent: cause.id })}>
            {describe(cause) ?? cause.type}
          </button>
        </p>
      )}
      {routing && (
        <section>
          <h3>Who noticed it</h3>
          {routing.payload.summary && <p className="muted small">Read as: {routing.payload.summary}</p>}
          {considered.length > 0 && (
            <table className="rows">
              <tbody>
                {considered.map(([agent, ss]) => {
                  const rule = ss.find((s) => s.stage === "rule");
                  const score = ss.find((s) => s.stage === "score");
                  const glance = ss.find((s) => s.stage === "glance");
                  const outcome = glance ? glance.decision! : ss.some((s) => s.stage === "wake") ? "act" : ss.some((s) => s.stage === "digest") ? "later" : rule?.passed ? "not relevant enough" : "not their topic";
                  const why = glance?.reason ?? score?.reason ?? (score?.score !== undefined ? `relevance ${score.score.toFixed(2)}, needs ${score.threshold?.toFixed(2)}` : rule?.reason);
                  return (
                    <tr key={agent} className={outcome === "act" ? "acted" : ""}>
                      <td>
                        <button className="link" onClick={() => setState({ selected: agent, focusEvent: null })}>
                          {personName(agent)}
                        </button>
                      </td>
                      <td className="outcome">{OUTCOME[outcome] ?? outcome}</td>
                      <td className="muted small">{why}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          {filtered.length > 0 && (
            <p className="muted small">
              {filtered.length} other {filtered.length === 1 ? "person" : "people"} never saw it: {[...new Set(filtered.map((ss) => ss[0]!.reason))].join(", ")}. No model was asked for them.
            </p>
          )}
        </section>
      )}
      {effects.length > 0 && (
        <section>
          <h3>What it led to</h3>
          <ul className="plain">
            {effects.map((x) => (
              <li key={x.id}>
                <button className="link" onClick={() => setState({ focusEvent: x.id })}>
                  {describe(x) ?? x.type}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function Level({ label, v }: { label: string; v: number }) {
  return (
    <div className="level">
      <span>{label}</span>
      <span className="track" aria-label={`${label} ${Math.round(v * 100)}%`}>
        <span style={{ width: `${Math.round(v * 100)}%` }} />
      </span>
    </div>
  );
}

export function Person({ id }: { id: string }) {
  const hello = useStore((s) => s.hello);
  const live = useStore((s) => s.people[id]);
  const events = useStore((s) => s.events);
  const showThoughts = useStore((s) => s.showThoughts);
  const [tab, setTab] = useState<"talk" | "profile" | "personality">("talk");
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
  const waiting = useMemo(() => {
    const lastMine = [...convo].reverse().find((e) => e.type === "user.chat");
    return !!lastMine && !convo.some((e) => e.seq > lastMine.seq && e.type === "message.sent" && agentOf(e.source) === id);
  }, [convo, id]);
  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  }, [convo.length, tab]);
  useEffect(() => {
    // talking to someone means the composer is addressed to them
    setState({ composer: { mode: "message", to: [id] } });
  }, [id]);

  if (!p) return null;
  const first = p.name.split(" ")[0];
  const line = (e: SimEvent) => {
    const mine = e.type === "user.chat";
    const thought = e.type === "agent.thought";
    const to = e.type === "message.sent" ? (e.payload.to as string[]).map((t) => (t === "external:user" ? "you" : t.startsWith("external:") ? t.slice(9) : personName(t))).join(", ") : "";
    const from = mine ? "You" : e.type === "input.injected" ? e.payload.external_sender ?? "Someone" : personName(agentOf(e.source));
    return (
      <li key={e.id} className={`msg ${mine ? "mine" : ""} ${thought ? "thought" : ""}`}>
        <button onClick={() => setState({ focusEvent: e.id })}>
          <span className="meta">
            {thought ? `${first} thinks` : `${from}${to ? ` to ${to}` : ""}`}, {timeOf(e.ts_sim)}
          </span>
          <span className="text">{String(e.payload.subject ? `${e.payload.subject}\n\n` : "") + String(e.payload.body ?? e.payload.thought ?? e.payload.title ?? "")}</span>
        </button>
      </li>
    );
  };
  return (
    <div className="panel person">
      <Back onClick={() => setState({ selected: null })} label="What happened" />
      <h2>{p.name}</h2>
      <p className="muted">{p.title}</p>
      {live && (
        <div className="levels">
          <Level label="Mood" v={live.mood} />
          <Level label="Energy" v={live.energy} />
          <Level label="Stress" v={live.stress} />
        </div>
      )}
      {live && (
        <p className="muted small">
          {live.absent ? `Away today (${live.absent}). ` : ""}
          Picked up {live.wakesToday} of {live.budget} things today
          {live.unread ? `, ${live.unread} unread` : ""}
          {live.digest ? `, ${live.digest} saved for later` : ""}.
        </p>
      )}

      <div className="segmented tabs" role="tablist">
        <button role="tab" aria-selected={tab === "talk"} onClick={() => setTab("talk")}>
          Conversation
        </button>
        <button role="tab" aria-selected={tab === "profile"} onClick={() => setTab("profile")}>
          Profile
        </button>
        <button role="tab" aria-selected={tab === "personality"} onClick={() => setTab("personality")}>
          Personality
        </button>
      </div>

      {tab === "personality" ? (
        <Personality card={p.personality} />
      ) : tab === "profile" ? (
        <Profile sections={p.profile} />
      ) : (
        <>
          <label className="check">
            <input type="checkbox" checked={showThoughts} onChange={(e) => setState({ showThoughts: e.target.checked })} />
            Show what {first} thinks next to what they say
          </label>
          <div className="convo" ref={scroller}>
            {convo.length === 0 ? (
              <p className="muted">No conversation yet. Write to {first} in the box below the map.</p>
            ) : (
              <ol>{convo.map(line)}</ol>
            )}
            {waiting && <p className="muted small">{first} has your message and answers when they get to it.</p>}
          </div>
          {live && live.memory.length > 0 && (
            <details>
              <summary>What {first} remembers ({live.memory.length})</summary>
              <ul className="plain small">
                {live.memory.map((m, i) => (
                  <li key={i}>{m.text}</li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
    </div>
  );
}

/** The company itself: every field from the pack, with its sources. */
export function Company() {
  const hello = useStore((s) => s.hello);
  if (!hello) return null;
  return (
    <div className="panel company">
      <Back onClick={() => setState({ selected: null })} label="What happened" />
      <h2>{hello.company.name}</h2>
      <p className="muted small">What the simulation knows about the company, and where each value comes from. Click a source to see it.</p>
      <Profile sections={hello.company.profile} />
    </div>
  );
}

export function Side() {
  const selected = useStore((s) => s.selected);
  const focus = useStore((s) => s.focusEvent);
  if (focus) return <Why eventId={focus} />;
  if (selected === COMPANY) return <Company />;
  if (selected && selected !== EXTERNAL) return <Person key={selected} id={selected} />;
  return <Feed />;
}

