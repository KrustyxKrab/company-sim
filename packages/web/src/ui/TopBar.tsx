import { api, COMPANY, dayOf, setState, timeOf, useStore } from "../store";

const SPEEDS = [
  { v: 2, label: "Slow" },
  { v: 10, label: "Normal" },
  { v: 60, label: "Fast" },
];

function status(c: { playing: boolean; idle: boolean; stopReason: string | null }, watching: boolean): { text: string; tone: "" | "danger" } {
  if (watching) return c.stopReason ? { text: `Run ended: ${c.stopReason}`, tone: "" } : { text: "Watching: follows the run as it is written", tone: "" };
  if (c.stopReason) return { text: `Stopped: ${c.stopReason.replace(/^budget: /, "budget reached, ")}`, tone: "danger" };
  if (c.idle) return { text: "Waiting for you: nobody has anything left to do", tone: "" };
  return { text: c.playing ? "Running" : "Paused", tone: "" };
}

function ThemeIcon({ dark }: { dark: boolean }) {
  return dark ? (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <circle cx="8" cy="8" r="3" fill="none" stroke="currentColor" />
      <path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1" stroke="currentColor" strokeLinecap="round" />
    </svg>
  ) : (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <path d="M13 9.5A5.5 5.5 0 0 1 6.5 3a5.5 5.5 0 1 0 6.5 6.5Z" fill="none" stroke="currentColor" strokeLinejoin="round" />
    </svg>
  );
}

export function TopBar({ mode, onTheme }: { mode: "light" | "dark"; onTheme: () => void }) {
  const hello = useStore((s) => s.hello);
  const clock = useStore((s) => s.clock);
  const connected = useStore((s) => s.connected);
  if (!hello || !clock) {
    return (
      <header className="topbar">
        <span className="muted">{connected ? "Loading the company…" : "Connecting to the simulator on this machine…"}</span>
      </header>
    );
  }
  const watching = !!hello.watch;
  const st = status(clock, watching);
  const running = clock.playing && !clock.idle && !clock.stopReason;
  return (
    <header className="topbar">
      <div className="title">
        <button className="company link" onClick={() => setState({ selected: COMPANY, focusEvent: null })} title="What the simulation knows about the company">
          {hello.company.name}
        </button>
        <span className="scenario">{hello.scenario.title}</span>
      </div>

      <div className="controls">
        {!watching && (
          <>
            <button
              className="btn primary play"
              onClick={() => api.control({ playing: !clock.playing })}
              disabled={!!clock.stopReason}
              aria-label={running ? "Pause" : "Play"}
            >
              {running ? "Pause" : "Play"}
            </button>
            <div className="segmented" role="group" aria-label="Speed">
              {SPEEDS.map((s) => (
                <button key={s.v} aria-pressed={clock.speed === s.v} onClick={() => api.control({ speed: s.v })} title={`${s.v} simulated minutes per second`}>
                  {s.label}
                </button>
              ))}
            </div>
          </>
        )}
        <div className="clock" aria-label="Simulated time">
          <span>{dayOf(clock.now)}</span>
          <span className="time">{timeOf(clock.now).slice(4)}</span>
        </div>
      </div>

      <div className={`status ${st.tone}`}>{st.text}</div>

      <div className="end">
        <span className="muted small" title={hello.offline ? "No API key set: simple rules stand in for the models" : `${clock.calls} model calls`}>
          {hello.offline ? "Offline mode" : `$${clock.cost_usd.toFixed(3)} spent`}
        </span>
        <button className="btn icon" onClick={onTheme} aria-label={mode === "dark" ? "Use light theme" : "Use dark theme"}>
          <ThemeIcon dark={mode === "dark"} />
        </button>
      </div>
    </header>
  );
}
